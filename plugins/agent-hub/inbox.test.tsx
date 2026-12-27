// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
const change = (element: Element, init: { target: { value?: string; files?: File[] } }) => { if (element.getAttribute('contenteditable') !== null) { (element as HTMLElement).dataset.testValue = init.target.value ?? ''; fireEvent.input(element); } else fireEvent.change(element, init); };
import { renderSlot as sdkRenderSlot } from '@get-bb/plugin-sdk/testing/app';
const renderSlot = ((slot: any, props: any, options: any = {}) => sdkRenderSlot(slot, props, { ...options, sdk: { ...options.sdk, projects: { ...options.sdk?.projects, attachments: { read: () => new Promise(() => {}), ...options.sdk?.projects?.attachments } }, threads: { ...options.sdk?.threads, queuedMessages: { list: () => Promise.resolve([]), ...options.sdk?.threads?.queuedMessages }, context: options.sdk?.threads?.context ?? (() => Promise.resolve({ usage: null })) } } })) as typeof sdkRenderSlot;
const cards = vi.hoisted(() => ({ renders: 0, byThread: {} as Record<string, number> }));
// The harness fixes sidebar threads at render; a test that needs a sidebar change sets sidebarOverride.threads and re-renders.
const sidebarOverride = vi.hoisted(() => ({ threads: undefined as any[] | undefined, listeners: new Set<() => void>() }));
vi.mock('@get-bb/plugin-sdk/app', async importOriginal => { const actual = await importOriginal<typeof import('@get-bb/plugin-sdk/app')>(); const { useEffect, useReducer } = await import('react'); return { ...actual, ThreadChat: ({threadId}: any) => <div data-thread-chat={threadId}>Raw thread transcript</div>, experimental_PermissionModePicker: ({ value, onChange }: any) => <button data-permission-picker onClick={() => onChange('full')}>{value}</button>, experimental_ProviderModelPicker: ({ value, onChange, allowProviderChange, routing }: any) => <button data-model-picker data-routing={JSON.stringify(routing)} data-provider-change={String(allowProviderChange)} onClick={() => onChange({ providerId: allowProviderChange && value.model === 'handoff-current' ? 'provider_other' : value.providerId, model: 'model-chosen', reasoningLevel: 'high', serviceTier: 'priority' })}>{value.model}</button>, experimental_useSidebarThreads: () => { const sidebar = actual.experimental_useSidebarThreads(); const [, bump] = useReducer((n: number) => n + 1, 0); useEffect(() => { sidebarOverride.listeners.add(bump); return () => { sidebarOverride.listeners.delete(bump); }; }, []); const rows = sidebarOverride.threads; return rows ? { ...sidebar, threads: rows } : sidebar; } }; });
vi.mock('./app', async importOriginal => { const app = await importOriginal<typeof import('./app')>(); return { ...app, ItemCard: (props: Parameters<typeof app.ItemCard>[0]) => { cards.renders++; cards.byThread[props.item.threadId]=(cards.byThread[props.item.threadId] ?? 0)+1; return app.ItemCard(props); } }; });
import { receivePage, History, Inbox, groupItems, conversation } from './inbox';
import { atEnd } from './reading-place';
import { VOICE_BUSY } from './composer';
import { selectContact } from './open-chat';
import { itemSchema, type Item } from './contract';
const base: Item = itemSchema.parse({ id:'ans_one', kind:'mine', threadId:'thr_one', projectId:'pr_one', threadTitle:'One', projectName:'Project', status:'answered', question:'Question one', questionSeq:1, requestId:null, turnId:null, candidate:null, candidateSeq:null, interim:null, interimSeq:null, answer:'Answer one', answerSeq:2, answerSource:'turn', resolveTurnId:null, note:null, snoozedUntil:null, failedAt:null, likelyInterim:false, options:null, taskKey:null, readAt:null, pinned:false, dismissedAt:null, threadDeleted:false, createdAt:Date.now(), updatedAt:Date.now() });
const one = { threadId:'thr_one', threadTitle:'One', projectId:'pr_one', projectName:'Project', unread:1, lastAt:Date.now(), preview:'Answer one' };
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });
function setup(options: { recipients?: typeof one[]; list?: (input: any) => any; send?: (input: any) => any; queuedMessages?: any; interactions?: any; context?: any; sidebarThreads?: any; rpc?: any; plugins?: any; props?: Record<string, unknown>; events?: any; providers?: any; editMessage?: (input: any) => any; defaultExecutionOptions?: any; promptHistory?: any; spawn?: any } = {}) {
  const read = options.list ?? (() => ({ items:[base], nextCursor:null })), send = vi.fn(options.send ?? (() => Promise.resolve({}))), list = vi.fn(read);
  // Like the server: a queue row is linked while an item of the thread, as the list reads now, still points at it.
  const links = async (input: { threadId: string; ids: string[] }) => { const { items } = await read({ view:'all', threadId:input.threadId, order:'activity', limit:50 }); return { linked: input.ids.filter(id => items.some((item: Item) => item.ownerAnswerQueueId === id)), replying:false }; };
  const slot = renderSlot({ component: Inbox }, options.props ?? {}, { rpc: { recipients: () => ({ recipients: options.recipients ?? [one] }), list, queueRowLinks: links, markRead: () => ({ ok:true }), markThreadRead: () => ({ ok:true }), sendChat: send, ...options.rpc }, sdk: { providers: options.providers, threads: { send, spawn: options.spawn, promptHistory: options.promptHistory, defaultExecutionOptions: options.defaultExecutionOptions, events: options.events, editMessage: options.editMessage, queuedMessages: options.queuedMessages, interactions: options.interactions, context: options.context }, ...(options.plugins ? { plugins: options.plugins } : {}) }, sidebarThreads: options.sidebarThreads } as any);
  const recipients = within(within(slot.container).getByRole('listbox', { name:'Recipients' }));
  return { slot, recipients, send, list };
}
it('shows a renamed thread at once from bb\'s live sidebar title', async () => {
  const idle = { projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'idle', runtimeStatus:'idle', queuedWork:'none', hasPendingInteraction:false, indicator:'none', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false }, environment:{ id:'env', path:'/x' } };
  const { recipients } = setup({ sidebarThreads: { threads:[{ ...idle, id:'thr_one', title:'Renamed' }], projects:[] } });
  expect(await recipients.findByText('Renamed')).toBeTruthy();
  expect(recipients.queryByText('One')).toBeNull();
});
it('previews a contact with sub-sessions as their tally: direct and nested, working and idle', async () => {
  const idle = { projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'idle', runtimeStatus:'idle', queuedWork:'none', hasPendingInteraction:false, indicator:'none', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false }, environment:{ id:'env', path:'/x' } };
  const busy = { ...idle, status:'active', runtimeStatus:'active', indicator:'runtime' };
  const { slot, recipients } = setup({ sidebarThreads: { threads:[{ ...idle, id:'thr_one', title:'One' }, { ...busy, id:'thr_a', title:'Lead A', parentThreadId:'thr_one' }, { ...idle, id:'thr_b', title:'Idle B', parentThreadId:'thr_one' }, { ...busy, id:'thr_c', title:'Nested C', parentThreadId:'thr_a' }], projects:[] } });
  expect(await recipients.findByText('2 sub + 1 nested · 2 working · 1 idle')).toBeTruthy();
  const contact = recipients.getByRole('option', { name:/One/ });
  fireEvent.click(contact); expect(recipients.queryByRole('list', { name:'Sub-sessions of One' })).toBeNull();
  fireEvent.click(recipients.getByRole('button', { name:'Show sub-sessions' }));
  const subs = within(recipients.getByRole('list', { name:'Sub-sessions of One' }));
  expect(subs.getAllByRole('listitem').map(li => [li.textContent, !!within(li).queryByRole('img', { name:'Working' }), li.querySelector('button')!.style.paddingLeft])).toEqual([['Lead A', true, '32px'], ['Nested C', true, '56px'], ['Idle B', false, '32px']]);
  expect(subs.queryAllByRole('option')).toHaveLength(0); expect(subs.queryAllByRole('button')).toHaveLength(4); expect(subs.getAllByRole('button', { name:'Hide nested sub-sessions' })).toHaveLength(1);
  // Unbroken guides as bb draws them: a level's line runs under its parent's icon down to the middle of its last child.
  expect(subs.getAllByRole('listitem').map(li => Array.from(li.querySelectorAll<HTMLElement>('[data-guide]'), g => `${g.style.left} ${g.classList.contains('h-1/2') ? 'half' : 'full'}`))).toEqual([['24px full'], ['24px full', '40px half'], ['24px half']]);
  fireEvent.contextMenu(subs.getByText('Nested C'));
  fireEvent.click(await slot.findByRole('menuitem', { name:'Copy ID' }));
  await waitFor(() => expect(slot.experimental_clipboardWrites).toEqual([{ text:'thr_c' }]));
  fireEvent.click(recipients.getByRole('button', { name:'Hide sub-sessions' }));
  expect(recipients.queryByRole('list', { name:'Sub-sessions of One' })).toBeNull();
});
it('badges a contact avatar with its thread\'s agent provider', async () => {
  const idle = { projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'idle', runtimeStatus:'idle', queuedWork:'none', hasPendingInteraction:false, indicator:'none', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false }, environment:{ id:'env', path:'/x' } };
  const { recipients } = setup({ sidebarThreads: { threads:[{ ...idle, id:'thr_one', title:'Renamed', providerId:'codex' }], projects:[] } });
  expect(await recipients.findByTitle('codex')).toBeTruthy();
});
it('mutes read rows, shows the caught-up line, and previews failures', async () => {
  const { slot, recipients } = setup({ recipients:[{ ...one, unread:0, preview:'Turn failed: Question one' }] });
  expect(await recipients.findByText('Turn failed: Question one')).toBeTruthy();
  expect(slot.queryByText('All caught up')).toBeNull();
  expect(recipients.queryByLabelText(/unread/)).toBeNull();
  expect(recipients.getByRole('option').className).toContain('opacity-50');
});
it('sends draft intent through the Agent Hub app RPC', async () => {
  const { slot, recipients, send } = setup(); fireEvent.click(await recipients.findByRole('option'));
  const editor = await slot.findByRole('textbox', { name:'Send message' });
  change(editor, { target:{ value:'Hello' } }); fireEvent.click(slot.getByRole('button', { name:'More send options' })); fireEvent.click(slot.getByRole('menuitem', { name:'Save draft' }));
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(send.mock.calls[0]![0]).toMatchObject({ threadId:'thr_one', mode:'draft' });
  expect(send.mock.calls[0]![0]).not.toHaveProperty('originPluginId');
});
it('keeps a failed draft and edits made during a pending send', async () => {
  let reject!: (error: Error) => void;
  const { slot, recipients, send } = setup({ send: () => new Promise((_, no) => { reject = no; }) }); fireEvent.click(await recipients.findByRole('option'));
  const editor = await slot.findByRole('textbox', { name:'Send message' }); change(editor, { target:{ value:'First' } }); fireEvent.click(slot.getByRole('button', { name:'Send message' }));
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  await act(async () => { reject(new Error('Offline')); });
  expect(editor.textContent).toBe('First');
  await waitFor(() => expect(localStorage.getItem('bb-plugin-answers:page:compose:thr_one')).toContain('First'));
  expect(slot.getByRole('alert').textContent).toContain('Delivery uncertain');
});
it('saves each draft edit immediately so other inboxes see the latest text', async () => {
  const { slot, recipients } = setup(); fireEvent.click(await recipients.findByRole('option'));
  const editor = await slot.findByRole('textbox', { name:'Send message' });
  vi.useFakeTimers();
  try {
    change(editor, { target:{ value:'H' } });
    expect(localStorage.getItem('bb-plugin-answers:page:compose:thr_one') ?? '').toContain('"H"');
    change(editor, { target:{ value:'He' } });
    expect(localStorage.getItem('bb-plugin-answers:page:compose:thr_one') ?? '').toContain('"He"');
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(localStorage.getItem('bb-plugin-answers:page:compose:thr_one') ?? '').toContain('"He"');
  } finally { vi.useRealTimers(); }
});
it('jumps directly to a search result without fetching intermediate pages', async () => {
  const old = { ...base, id:'ans_old', question:'Ancient question', answer:'Ancient answer' };
  const { slot, recipients, list } = setup({ list: input => input.query ? { items:[old], nextCursor:null } : input.anchor ? { items:[old], nextCursor:null, newerCursor:'1|ans_old' } : input.after ? { items:[base], nextCursor:null, newerCursor:'2|ans_one' } : { items:[base], nextCursor:'1|ans_one' } });
  fireEvent.click(await recipients.findByRole('option')); await slot.findByText('Answer one');
  fireEvent.click(slot.getByRole('button', { name:'Search conversation' })); change(slot.getByRole('textbox', { name:'Search conversation' }), { target:{ value:'Ancient' } });
  fireEvent.click(await slot.findByRole('option', { name:/Ancient answer/ }));
  await waitFor(() => expect(list).toHaveBeenCalledWith(expect.objectContaining({ anchor:'ans_old' })));
  await waitFor(() => expect(document.querySelector('[data-history-ids~="ans_old"]')?.hasAttribute('data-flash')).toBe(true));
  expect(list.mock.calls.some(([input]) => input.cursor)).toBe(false);
  expect(slot.getByRole('button', {name:'Load newer'})).toBeTruthy();
});

it('retains a newer edit after the sent snapshot resolves', async () => {
  let resolve!: (value: object) => void;
  const { slot, recipients } = setup({ send: () => new Promise(done => { resolve = done; }) }); fireEvent.click(await recipients.findByRole('option'));
  const editor = await slot.findByRole('textbox', { name:'Send message' }); change(editor, { target:{ value:'First' } }); fireEvent.click(slot.getByRole('button', { name:'Send message' }));
  change(editor, { target:{ value:'Second' } }); await act(async () => { resolve({}); });
  expect(editor.textContent).toBe('Second'); await waitFor(() => expect(localStorage.getItem('bb-plugin-answers:page:compose:thr_one')).toContain('Second'));
});
it('keeps a send tied to its original thread after switching', async () => {
  let resolve!: (value: object) => void; const two = { ...one, threadId:'thr_two', threadTitle:'Two', preview:'Second preview' };
  const { slot, recipients, send } = setup({ recipients:[one, two], send: () => new Promise(done => { resolve = done; }) });
  fireEvent.click((await recipients.findAllByRole('option'))[0]!); const editor = await slot.findByRole('textbox', { name:'Send message' });
  change(editor, { target:{ value:'For one' } }); fireEvent.click(slot.getByRole('button', { name:'Send message' }));
  fireEvent.click(recipients.getAllByRole('option')[1]!); change(slot.getByRole('textbox', { name:'Send message' }), { target:{ value:'For two' } });
  await act(async () => { resolve({}); }); expect(send.mock.calls[0]![0].threadId).toBe('thr_one');
  expect(slot.getByRole('textbox', { name:'Send message' }).textContent).toBe('For two');
});
it.each([
  ['at the newest message', { top:5, depth:1, bottom:true }, 1000],
  ['scrolled up', { top:5, depth:1 }, 5],
] as const)('reopens a chat the reader left %s there', async (_, saved, expected) => {
  localStorage.setItem('bb-plugin-answers:page:scroll', JSON.stringify({ thr_one: saved }));
  const tops = new WeakMap<Element, number>();
  const spies = [
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return tops.get(this) ?? 0; }),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { tops.set(this, value); }),
  ];
  try {
    const { slot, recipients } = setup({ list: () => ({ items:[{ ...base, readAt:1 }], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
    await slot.findByRole('list', { name:'History' });
    await waitFor(() => expect(tops.get(document.querySelector('[aria-label=History]')!.closest('.overflow-auto')!)).toBe(expected));
  } finally { spies.forEach(spy => spy.mockRestore()); localStorage.removeItem('bb-plugin-answers:page:scroll'); }
});
it('counts only a reader at the exact bottom (within 2px) as at the end', () => {
  const view = (top: number) => ({ scrollHeight: 2000, clientHeight: 800, scrollTop: top }) as HTMLElement;
  expect(atEnd(view(1200))).toBe(true); expect(atEnd(view(1198))).toBe(true);
  expect(atEnd(view(1195))).toBe(false); expect(atEnd(view(1187))).toBe(false); expect(atEnd(view(1000))).toBe(false);
});
it('reopens a chat the reader left scrolled up at their place, not at a New divider below it', async () => {
  localStorage.setItem('bb-plugin-answers:page:scroll', JSON.stringify({ thr_one: { top:5, depth:1, anchor:'ans_old', offset:0 } }));
  const tops = new WeakMap<Element, number>();
  const spies = [
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return tops.get(this) ?? 0; }),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { tops.set(this, value); }),
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) { return this.hasAttribute('data-new') ? 700 : 0; }),
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) { return { top: this.dataset.historyIds === 'ans_old' ? 300 : 0, bottom:0, left:0, right:0, width:0, height:0 } as DOMRect; }),
  ];
  try {
    const old = { ...base, id:'ans_old', question:'Old one', readAt:1, createdAt:1, answeredAt:1 }, fresh = { ...base, id:'ans_new', question:'New one', questionSeq:5, answer:'Unread reply', readAt:null, createdAt:2, answeredAt:2 };
    const { slot, recipients } = setup({ list: () => ({ items:[fresh, old], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
    await slot.findByText('Unread reply');
    expect(document.querySelector('[data-new]')).not.toBeNull();
    await waitFor(() => expect(tops.get(document.querySelector('[aria-label=History]')!.closest('.overflow-auto')!)).toBe(300));
  } finally { spies.forEach(spy => spy.mockRestore()); localStorage.removeItem('bb-plugin-answers:page:scroll'); }
});
it('keeps the card a scrolled-up reader is on in place when something above it changes height', async () => {
  const observers: (() => void)[] = [];
  vi.stubGlobal('ResizeObserver', class { constructor(private callback: () => void) { observers.push(() => this.callback()); } observe() {} disconnect() {} });
  const tops = new WeakMap<Element, number>(); let cardTop = 100;
  const spies = [
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500),
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400),
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2000),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return tops.get(this) ?? 0; }),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { tops.set(this, value); }),
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) { const top = this.dataset.historyIds === 'ans_two' ? cardTop - (tops.get(this.closest('.overflow-auto')!) ?? 0) : 0; return { top, bottom: this.dataset.historyIds === 'ans_two' ? top + 50 : 0, left:0, right:0, width:0, height:0 } as DOMRect; }),
  ];
  try {
    const items = [{ ...base, id:'ans_two', question:'Second', readAt:1, createdAt:2, answeredAt:2 }, { ...base, readAt:1 }];
    const { slot, recipients } = setup({ list: () => ({ items, nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
    await slot.findByText('Second');
    const view = document.querySelector('[aria-label=History]')!.closest('.overflow-auto') as HTMLElement;
    fireEvent.wheel(view); tops.set(view, 0); fireEvent.scroll(view); // the reader takes over, scrolled up (1500px from the end)
    await new Promise(resolve => setTimeout(resolve, 30));
    cardTop = 160; act(() => observers.forEach(run => run())); // a card above grew by 60px
    expect(tops.get(view)).toBe(60);
  } finally { spies.forEach(spy => spy.mockRestore()); vi.unstubAllGlobals(); }
});
// A turn's row wraps the owner's message (with its image), the work log and the answer: the image growing from its pill must not move the text the reader is on.
it.each([
  ['an image above the reading line grows', -300, 0, 0, 0, 160],
  ['a reader at the bottom follows the growth to the newest', -300, 0, 1500, 1500, 1660],
  ['an image below the reading line grows', -300, 2, 0, 0, 0],
  ['an image in a row whose top is in view grows', 100, 0, 0, 0, 0],
])('keeps a scrolled-up reader\'s text in place when %s', async (_name, rowTop, grower, start, _from, expected) => {
  const observers: (() => void)[] = [];
  vi.stubGlobal('ResizeObserver', class { constructor(private callback: () => void) { observers.push(() => this.callback()); } observe() {} disconnect() {} });
  const tops = new WeakMap<Element, number>(), heights = [200, 300, 300, 300]; let grown = 0;
  const spies = [
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500),
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400),
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => 2000 + grown),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return tops.get(this) ?? 0; }),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { tops.set(this, Math.min(value, 2000 + grown - 500)); }), // a browser clamps
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      // rowTop: where the row is at the offset the test starts from; it moves with the scroll.
      const scrolled = (tops.get(this.closest('.overflow-auto')!) ?? 0) - start;
      const rect = (top: number, height: number) => ({ top: top - scrolled, bottom: top - scrolled + height, left:0, right:0, width:0, height }) as DOMRect;
      if (this.dataset.historyIds === 'ans_two') return rect(rowTop, heights.reduce((sum, height) => sum + height, 0));
      const row = this.parentElement?.parentElement, index = Array.from(this.parentElement?.children ?? []).indexOf(this);
      if (row?.dataset.historyIds === 'ans_two') return rect(rowTop + heights.slice(0, index).reduce((sum, height) => sum + height, 0), heights[index] ?? 0);
      return { top:0, bottom:0, left:0, right:0, width:0, height:0 } as DOMRect;
    }),
  ];
  try {
    const items = [{ ...base, id:'ans_two', question:'Second', answer:'Answer two', attachments:[{ type:'localImage' as const, path:'/pic.png', name:'pic.png' }], readAt:1, createdAt:2, answeredAt:2 }, { ...base, readAt:1 }];
    const { slot, recipients } = setup({ list: () => ({ items, nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
    await slot.findByText('Answer two');
    const view = document.querySelector('[aria-label=History]')!.closest('.overflow-auto') as HTMLElement;
    fireEvent.wheel(view); tops.set(view, start); fireEvent.scroll(view); // the reader takes over
    await new Promise(resolve => setTimeout(resolve, 30));
    heights[grower]! += 160; grown = 160; act(() => observers.forEach(run => run()));
    expect(tops.get(view)).toBe(expected);
  } finally { spies.forEach(spy => spy.mockRestore()); vi.unstubAllGlobals(); }
});
// The chat as the scroll code sees it: the reader's card at cardY in the content, shown at cardY - scrollTop in a view at 0.
const spies: { mockRestore(): void }[] = [];
const restorePage = () => { spies.splice(0).forEach(spy => spy.mockRestore()); vi.unstubAllGlobals(); };
async function scrolledUp(older?: () => Promise<object>, preceded = false) {
  const observers: (() => void)[] = [], page = { width:400, viewport:500, height:2000, cardY:1100, top:0 };
  // ans_two starts at cardY; with `preceded`, ans_one fills everything above it, so it rewraps with the chat.
  vi.stubGlobal('ResizeObserver', class { constructor(private callback: () => void) { observers.push(() => this.callback()); } observe() {} disconnect() {} });
  spies.push(
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => page.viewport),
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => page.width),
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => page.height),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('overflow-auto') ? page.top : 0; }),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { if (this.classList.contains('overflow-auto')) page.top = Math.max(0, Math.min(value, page.height - page.viewport)); }),
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) { const id = this.dataset.historyIds, card = id === 'ans_two', top = card ? page.cardY - page.top : id === 'ans_one' && preceded ? -page.top : 0; return { top, bottom: card ? top + 500 : id === 'ans_one' && preceded ? page.cardY - page.top : 0, left:0, right:0, width:0, height:0 } as DOMRect; }),
  );
  const two = { ...base, id:'ans_two', question:'Second', answer:'Answer two', readAt:1, createdAt:2, answeredAt:2 };
  const { slot, recipients } = setup({ list: (input: any) => input.cursor ? older!() : input.query ? { items:[two], nextCursor:null } : { items: preceded ? [{ ...base, readAt:1, createdAt:1, answeredAt:1 }, two] : [two], nextCursor: older ? '1|ans_two' : null } });
  fireEvent.click(await recipients.findByRole('option')); await slot.findByText('Answer two');
  const view = document.querySelector('[aria-label=History]')!.closest('.overflow-auto') as HTMLElement;
  if (preceded) expect(Array.from(view.querySelectorAll<HTMLElement>('[data-history-ids]'), row => row.dataset.historyIds)).toEqual(['ans_one', 'ans_two']);
  const scroll = async (top: number) => { page.top = top; fireEvent.scroll(view); await act(() => new Promise<void>(done => requestAnimationFrame(() => done()))); };
  fireEvent.wheel(view); await scroll(1000); // the reader takes over, the card 100px under the view's top
  return { slot, view, page, scroll, resize: () => act(() => observers.forEach(run => run())) };
}
it('keeps the reader\'s place when the chat widens and the browser clamps the scroll before the resize is seen', async () => {
  try {
    const { page, scroll, resize } = await scrolledUp();
    page.width = 700; page.height = 1200; page.cardY = 700; await scroll(700); // rewrapped; 700 is the new end
    resize();
    expect(page.top).toBe(600);
    await new Promise(done => setTimeout(done, 250));
    expect(JSON.parse(localStorage.getItem('bb-plugin-answers:page:scroll') ?? '{}').thr_one?.bottom).toBeUndefined();
  } finally { restorePage(); }
});
it.each([['in the same drag', 0], ['after the resize settles', 1100]])('goes back to the reader\'s offset once a later layout allows it, %s', async (_name, wait) => {
  try {
    const { page, scroll, resize } = await scrolledUp();
    page.width = 520; page.height = 1200; page.cardY = 850; await scroll(700); // too short to put the card back
    resize(); expect(page.top).toBe(700);
    if (wait) { await act(() => new Promise<void>(done => setTimeout(done, wait))); page.height = 1300; }
    else { page.width = 700; page.height = 1150; page.cardY = 700; await scroll(650); }
    resize();
    expect(page.cardY - page.top).toBe(100);
  } finally { restorePage(); }
});
// The wider chat rewraps the card above shorter and ends before the reader's card can be put back, so it shows the card above.
it.each([
  ['restores it at the old width', 'width', 1150],
  ['completes it as the chat grows below in two steps', 'growth', 900],
  ['drops it once the reader scrolls', 'scroll', 900],
])('keeps the noted card through a clamped resize that settles and %s', async (_name, then, expected) => {
  try {
    const { page, scroll, resize } = await scrolledUp(undefined, true);
    const wait = () => act(() => new Promise<void>(done => setTimeout(done, 1100)));
    await scroll(1150); // the card above ends 50px over the view's top
    page.width = 520; page.height = 1200; page.cardY = 850; await scroll(700);
    resize(); await wait();
    if (then === 'growth') { page.height = 1300; resize(); await scroll(800); page.height = 1500; resize(); }
    else { if (then === 'scroll') await scroll(650); page.width = 400; page.height = 2000; page.cardY = 1100; resize(); }
    expect(page.top).toBe(expected);
  } finally { restorePage(); }
});
it('corrects once for what changed while the chat was hidden', async () => {
  try {
    const { page, resize } = await scrolledUp();
    page.viewport = page.width = page.top = 0; resize();
    page.viewport = 500; page.width = 400; page.cardY += 160; page.height += 160; resize();
    expect(page.top).toBe(1160);
    resize(); expect(page.top).toBe(1160);
  } finally { restorePage(); }
});
it.each([['up before the next frame notes the place', true, 760], ['up before the resize is seen', false, 760], ['down by as much as the picture grew', false, 1160]])('adds only what grew above when a picture loaded and the reader scrolled %s', async (_name, byScroll, top) => {
  try {
    const { page, scroll, resize } = await scrolledUp();
    page.cardY += 160; page.height += 160;
    if (byScroll) await scroll(top); else { page.top = top; resize(); }
    expect(page.top).toBe(top + 160);
    resize(); expect(page.top).toBe(top + 160);
  } finally { restorePage(); }
});
it('keeps the place on an older page by the card, not by a height that also grew below it', async () => {
  try {
    let land!: (value: object) => void;
    const { slot, page } = await scrolledUp(() => new Promise(done => { land = done; }));
    fireEvent.click(slot.getByRole('button', { name:'Load earlier' }));
    await waitFor(() => expect(land).toBeTypeOf('function'));
    page.cardY += 400; page.height += 590; // 400 of older rows above, 190 of a picture below
    await act(async () => { land({ items:[{ ...base, readAt:1 }], nextCursor:null }); });
    await waitFor(() => expect(document.querySelector('[data-history-ids="ans_one"]')).toBeTruthy());
    expect(page.top).toBe(1400);
  } finally { restorePage(); }
});
it('holds the card a jump landed on while content loads above it, until the reader acts', async () => {
  try {
    const { slot, view, page, scroll, resize } = await scrolledUp();
    page.top = 300;
    fireEvent.click(slot.getByRole('button', { name:'Search conversation' })); change(slot.getByRole('textbox', { name:'Search conversation' }), { target:{ value:'Second' } });
    fireEvent.click(await slot.findByRole('option', { name:/Answer two/ }));
    await waitFor(() => expect(page.top).toBe(1100));
    await scroll(1100); // the browser reports the jump's own write
    page.cardY += 160; resize(); expect(page.top).toBe(1260);
    await scroll(1260);
    fireEvent.wheel(view); await scroll(1000); resize(); expect(page.top).toBe(1000);
  } finally { restorePage(); }
});
it('takes a jump to an update inside a collapsed Background group to that update, not to the group', async () => {
  const observers: (() => void)[] = [];
  let top = 0;
  vi.stubGlobal('ResizeObserver', class { constructor(private callback: () => void) { observers.push(() => this.callback()); } observe() {} disconnect() {} });
  spies.push(
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500),
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400),
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(3000),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(() => top),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation((value: number) => { top = Math.max(0, Math.min(value, 2500)); }),
    // The group starts 300 into the chat; its first update sits 800 below the group's header, out of the view.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const box = (y: number, height: number) => ({ top: y, bottom: y + height, height, width: 400, left: 0, right: 400 }) as DOMRect;
      if (this.classList.contains('overflow-auto')) return box(0, 500);
      if (this.closest('[data-item-id="ans_u1"]')) return box(1100 - top, 100);
      return this.closest('[data-update-group]') || this.querySelector('[data-update-group]') ? box(300 - top, 1500) : box(1800 - top, 100);
    }),
  );
  try {
    const { slot, recipients } = setup({ list: () => ({ items:[quiet(3, 'Third report'), quiet(2, 'Second report'), quiet(1, 'First report')], nextCursor:null }) });
    fireEvent.click(await recipients.findByRole('option'));
    const toggle = await slot.findByRole('button', { name:/2 background updates/ });
    fireEvent.click(slot.getByRole('button', { name:'Search conversation' })); change(slot.getByRole('textbox', { name:'Search conversation' }), { target:{ value:'First' } });
    fireEvent.click(await slot.findByRole('option', { name:/First report/ }));
    await waitFor(() => expect(toggle.getAttribute('aria-expanded')).toBe('true'));
    act(() => observers.forEach(run => run()));
    expect(top).toBe(1100);
  } finally { restorePage(); }
});
it('groups consecutive questions with a shared answer', async () => {
  const other = { ...base, id:'ans_two', question:'Question two', questionSeq:3, answer:'Shared answer', turnId:'turn_one', answerSeq:4 };
  const first = { ...base, answer:'Shared answer', turnId:'turn_one', answerSeq:4 };
  const { slot, recipients } = setup({ list: () => ({ items:[other, first], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('Shared answer'); expect(slot.getAllByText('Shared answer')).toHaveLength(1);
  expect(document.querySelectorAll('[data-history-ids]')).toHaveLength(1);
});
it('shows the owner\'s reply to an agent question once: as the message it sent, not again under the question', async () => {
  const ask = { ...base, id:'ans_ask', kind:'for_me' as const, status:'replied' as const, question:'Pick one?', questionSeq:2, answer:'Take B', createdAt:1 };
  const sent = { ...base, id:'ans_sent', question:'> Pick one?\n\nTake B', questionSeq:3, answer:null, status:'waiting' as const, createdAt:2 };
  const { slot, recipients } = setup({ list: () => ({ items:[sent, ask], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  await slot.findAllByText('Pick one?');
  expect(document.body.textContent!.split('Take B')).toHaveLength(2);
});
// 11:01 deferred question, 11:24 child update, 11:30 the answer.
const asked = Date.now() - 3600000, minute = 60000;
const late = { ...base, id:'ans_q', question:'Deferred question', interim:'Working on it', answer:'Final answer', createdAt:asked, answeredAt:asked + 29 * minute };
const between = { ...base, id:'ans_upd', kind:'update' as const, question:'', questionSeq:null, answer:'Child report', createdAt:asked + 23 * minute, answeredAt:asked + 23 * minute };
const before = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
it('shows a question and its steer deferred by one turn together, with the interim reply once', async () => {
  const mate = (id: string, question: string, n: number) => ({ ...base, id, question, questionSeq:n, status:'deferred' as const, turnId:'u', answer:null, answerSeq:null, answeredAt:null, interim:'Looking into it', interimSeq:9, createdAt:asked + n * minute });
  const { slot, recipients } = setup({ list: () => ({ items:[mate('ans_s', 'Also check files', 2), mate('ans_q', 'It crashes', 1)], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('It crashes'); expect(slot.getByText('Also check files')).toBeTruthy();
  expect(slot.getAllByText('Looking into it')).toHaveLength(1);
});
it('shows one reply that answers an older question and a new one once, echoing the older question as a bubble', async () => {
  const older = { ...base, id:'ans_old', question:'Older question', questionSeq:1, answer:'Shared reply', answerSeq:50, createdAt:asked, answeredAt:asked + 40 * minute };
  const newer = { ...base, id:'ans_new', question:'New question', questionSeq:5, answer:'Shared reply', answerSeq:50, createdAt:asked + 39 * minute, answeredAt:asked + 40 * minute };
  const { slot, recipients } = setup({ list: () => ({ items:[newer, older, between], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('New question');
  expect(slot.getAllByText('Shared reply')).toHaveLength(1);
  const home = document.querySelector('[data-history-ids="ans_new ans_old:answer"]')!;
  expect(home.querySelector('button[title="Go to the question"]')?.textContent).toBe('Older question');
});
it('echoes a quoted reply with a mention as the owner\'s words, the mention drawn like in the full bubble', async () => {
  const older = { ...base, id:'ans_old', question:'> **Tasks / Work Board** | No\n\nCan we ask @thread:thr_fpf to do it?', questionSeq:1, answer:'Shared reply', answerSeq:50, createdAt:asked, answeredAt:asked + 40 * minute };
  const newer = { ...base, id:'ans_new', question:'New question', questionSeq:5, answer:'Shared reply', answerSeq:50, createdAt:asked + 39 * minute, answeredAt:asked + 40 * minute };
  const { slot, recipients } = setup({ list: () => ({ items:[newer, older, between], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('New question');
  const echo = document.querySelector('button[title="Go to the question"]')!;
  expect(echo.textContent).not.toContain('**'); expect(echo.textContent).not.toContain('>');
  // The mention goes through bb's Markdown (a pill in the app), not as bare text.
  expect(echo.querySelector('[data-testid="bb-markdown"]')?.textContent).toBe('@thread:thr_fpf'); expect(echo.textContent).toBe('Can we ask @thread:thr_fpf to do it?');
});
it('notes the files of an echoed question on its bubble', async () => {
  const older = { ...base, id:'ans_old', question:'Older question', questionSeq:1, attachments:[{ type:'localFile' as const, path:'a.log', name:'a.log' }, { type:'localFile' as const, path:'b.log', name:'b.log' }], answer:'Shared reply', answerSeq:50, createdAt:asked, answeredAt:asked + 40 * minute };
  const newer = { ...base, id:'ans_new', question:'New question', questionSeq:5, answer:'Shared reply', answerSeq:50, createdAt:asked + 39 * minute, answeredAt:asked + 40 * minute };
  const { slot, recipients } = setup({ list: () => ({ items:[newer, older, between], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('New question');
  expect(document.querySelector('button[title="Go to the question"]')?.textContent).toBe('Older question· 2 files');
});
it('shows the robot at the end of the chat while the agent works with nothing of the owner pending', async () => {
  const thread = { id:'thr_one', projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'active', runtimeStatus:'active', queuedWork:'none', hasPendingInteraction:false, indicator:'runtime', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false } };
  const { slot, recipients } = setup({ sidebarThreads:{ threads:[thread], projects:[] } }); fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('Question one');
  expect(slot.getByRole('img', { name:'The agent is working' })).toBeTruthy();
  // Its line says what the robot acts out, not a generic "Working".
  expect(slot.getByRole('button', { name:/^Thinking(?: · |$)/ })).toBeTruthy();
});
it('offers Copy and Save under the owner\'s own message, like bb', async () => {
  const save = vi.fn(() => ({ id:'ans_saved', created:true })), writeText = vi.fn(async () => {});
  Object.assign(navigator, { clipboard: { writeText } });
  const { slot, recipients } = setup({ list: () => ({ items:[{ ...base, questionSeq:7 }], nextCursor:null }), rpc: { save } }); fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('Question one');
  fireEvent.click(slot.getAllByRole('button', { name:'Copy' })[0]!);
  await slot.findByRole('button', { name: 'Copied' });
  expect(slot.inspection.experimental_clipboardWrites).toContainEqual({ text: 'Question one' });
  fireEvent.click(slot.getByRole('button', { name:'Save to Agent Hub' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ threadId:'thr_one', seq:7, role:'user', text:'Question one' })));
});
it('folds a Won\'t reply question in the chat into one read-only line, while an open one stays only in the stack', async () => {
  const ask = { ...base, id:'ans_ask', kind:'for_me' as const, status:'open' as const, question:'Pick one?\n\nMore detail', answer:null, answerSeq:null, options:['Yes', 'No'], questionSeq:4 };
  const { slot, recipients } = setup({ list: (input: { view: string }) => ({ items: input.view === 'for_me' ? [] : [{ ...ask, declinedAt:Date.now() }, { ...ask, id:'ans_open', question:'Still open?', questionSeq:5 }, base], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  const line = await slot.findByRole('button', { name:/Pick one\?.*You chose Won’t reply/ });
  expect(slot.queryByText('Still open?')).toBeNull();
  expect(line.getAttribute('aria-expanded')).toBe('false'); expect(slot.queryByText(/More detail/)).toBeNull();
  fireEvent.click(line);
  expect(line.getAttribute('aria-expanded')).toBe('true'); expect(await slot.findByText(/More detail/)).toBeTruthy();
  expect(slot.getByText('Choices: Yes · No')).toBeTruthy(); expect(slot.queryByRole('button', { name:'Yes' })).toBeNull(); expect(slot.queryByRole('button', { name:'Reply' })).toBeNull();
});
it('folds a withdrawn question in the chat into one line that opens to its reason', async () => {
  const ask = { ...base, id:'ans_ask', kind:'for_me' as const, status:'open' as const, question:'Pick one?', answer:null, answerSeq:null, options:null, questionSeq:4, dismissedAt:5, answerSource:'agent' as const, note:'Found it in the docs' };
  const { slot, recipients } = setup({ list: (input: { view: string }) => ({ items: input.view === 'for_me' ? [] : [ask, base], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  const line = await slot.findByRole('button', { name:/Pick one\?.*Withdrawn by the agent/ });
  expect(slot.queryByText(/Found it in the docs/)).toBeNull();
  fireEvent.click(line);
  expect(await slot.findByText(/Found it in the docs/)).toBeTruthy(); expect(slot.getByText(/Reason:/)).toBeTruthy();
});
it('opens a folded form question to its whole text, steps included, and each part\'s choices with their descriptions', async () => {
  const questions = [{ id:'q1', prompt:'Colour?', options:[{ value:'r', label:'Red', description:'warm' }, { value:'b', label:'Blue' }], multiSelect:false, allowFreeText:false, required:true }, { id:'q2', prompt:'Size?', options:[{ value:'s', label:'S' }, { value:'l', label:'L' }], multiSelect:false, allowFreeText:false, required:true }];
  const ask = { ...base, id:'ans_ask', kind:'for_me' as const, status:'open' as const, question:'Pick a shirt\n\n1. Colour?\n2. Size?\n\nSteps: open the page, then compare', answer:null, answerSeq:null, options:null, questions, questionSeq:4, declinedAt:3 };
  const { slot, recipients } = setup({ list: (input: { view: string }) => ({ items: input.view === 'for_me' ? [] : [ask, base], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', { name:/Pick a shirt.*You chose Won’t reply/ }));
  expect(await slot.findByText(/Steps: open the page, then compare/)).toBeTruthy();
  expect(slot.getByText('1. Choices: Red (warm) · Blue')).toBeTruthy(); expect(slot.getByText('2. Choices: S · L')).toBeTruthy();
});
it('keeps an answered agent question in the chat as its card, not a folded line', async () => {
  const ask = { ...base, id:'ans_ask', kind:'for_me' as const, status:'replied' as const, question:'Pick one?', answer:'Yes', answerSeq:6, answerSource:'user' as const, options:['Yes', 'No'], questionSeq:4, declinedAt:3 };
  const { slot, recipients } = setup({ list: (input: { view: string }) => ({ items: input.view === 'for_me' ? [] : [ask, base], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('Pick one?');
  expect(slot.queryByRole('button', { name:/You chose Won’t reply|Withdrawn by the agent/ })).toBeNull();
});
describe('editing a sent message in its bubble', () => {
  const pic = { type:'localImage' as const, path:'/pic.png', name:'pic.png' }, doc = { type:'localFile' as const, path:'/draft.txt', name:'draft.txt' };
  const editSetup = (editMessage = vi.fn(async () => ({ ok:true, operationId:'op', requestSequence:9 }))) => {
    localStorage.setItem('bb-plugin-answers:page:compose', JSON.stringify({ thr_one: { text:'My draft', files:[doc] } }));
    const items = [{ ...base, id:'ans_two', question:'Second one', questionSeq:9, attachments:[pic], createdAt:base.createdAt + 1000 }, { ...base, questionSeq:7 }];
    return { editMessage, ...setup({ list: () => ({ items, nextCursor:null }), editMessage }) };
  };
  const bubbleEditor = (slot: ReturnType<typeof setup>['slot']) => slot.container.querySelector<HTMLElement>('[data-sent-message-inline-editor]');
  const draft = (slot: ReturnType<typeof setup>['slot']) => slot.getByRole('textbox', { name:'Send message' });
  it('opens the editor inside the bubble, keeps the bottom draft, and saves through threads.editMessage', async () => {
    const { slot, recipients, editMessage } = editSetup(); fireEvent.click(await recipients.findByRole('option'));
    await slot.findByText('Question one');
    expect(draft(slot).textContent).toBe('My draft');
    fireEvent.click(slot.getAllByRole('button', { name:'Edit message' })[0]!);
    const editor = bubbleEditor(slot)!;
    expect(within(editor).getByText('Editing message')).toBeTruthy();
    expect(within(editor).getByRole('textbox', { name:'Edit message' }).textContent).toBe('Question one');
    expect(draft(slot).textContent).toBe('My draft'); expect(slot.getByText('draft.txt')).toBeTruthy();
    fireEvent.click(within(editor).getByRole('button', { name:'Save' }));
    await waitFor(() => expect(editMessage).toHaveBeenCalledWith(expect.objectContaining({ threadId:'thr_one', expectedRequestSequence:7, input:[expect.objectContaining({ type:'text', text:'Question one' })] })));
    await waitFor(() => expect(bubbleEditor(slot)).toBeNull());
    expect(draft(slot).textContent).toBe('My draft'); expect(slot.getByText('draft.txt')).toBeTruthy();
  });
  it('keeps the sent message\'s attachments in the editor and sends them on Save', async () => {
    const { slot, recipients, editMessage } = editSetup(); fireEvent.click(await recipients.findByRole('option'));
    await slot.findByText('Second one');
    fireEvent.click(slot.getAllByRole('button', { name:'Edit message' })[1]!);
    const editor = bubbleEditor(slot)!;
    expect(within(editor).getByRole('textbox', { name:'Edit message' }).textContent).toBe('Second one');
    fireEvent.click(within(editor).getByRole('button', { name:'Save' }));
    await waitFor(() => expect(editMessage).toHaveBeenCalledWith(expect.objectContaining({ expectedRequestSequence:9, input:expect.arrayContaining([expect.objectContaining({ type:'localImage', path:'/pic.png' })]) })));
  });
  it.each(['button', 'Escape'])('cancels with %s: the bubble comes back, nothing rolls back, the draft stays', async how => {
    const { slot, recipients, editMessage } = editSetup(); fireEvent.click(await recipients.findByRole('option'));
    await slot.findByText('Question one');
    fireEvent.click(slot.getAllByRole('button', { name:'Edit message' })[0]!);
    const editor = bubbleEditor(slot)!;
    if (how === 'button') fireEvent.click(within(editor).getByRole('button', { name:'Cancel' })); else fireEvent.keyDown(within(editor).getByRole('textbox', { name:'Edit message' }), { key:'Escape' });
    await waitFor(() => expect(bubbleEditor(slot)).toBeNull());
    expect(slot.getByText('Question one')).toBeTruthy(); expect(editMessage).not.toHaveBeenCalled();
    expect(draft(slot).textContent).toBe('My draft');
  });
  it('edits one bubble at a time: Edit on another moves the editor there without sending', async () => {
    const { slot, recipients, editMessage } = editSetup(); fireEvent.click(await recipients.findByRole('option'));
    await slot.findByText('Second one');
    fireEvent.click(slot.getAllByRole('button', { name:'Edit message' })[0]!);
    fireEvent.click(slot.getAllByRole('button', { name:'Edit message' })[1]!);
    expect(slot.container.querySelectorAll('[data-sent-message-inline-editor]')).toHaveLength(1);
    expect(within(bubbleEditor(slot)!).getByRole('textbox', { name:'Edit message' }).textContent).toBe('Second one');
    expect(slot.getByText('Question one')).toBeTruthy(); expect(editMessage).not.toHaveBeenCalled();
  });
  it('does not show a failed save of one bubble in another bubble\'s editor opened meanwhile', async () => {
    let fail!: (e: Error) => void;
    const { slot, recipients } = editSetup(vi.fn(() => new Promise((_, reject) => { fail = reject; }))); fireEvent.click(await recipients.findByRole('option'));
    await slot.findByText('Second one');
    fireEvent.click(slot.getAllByRole('button', { name:'Edit message' })[0]!);
    fireEvent.click(within(bubbleEditor(slot)!).getByRole('button', { name:'Save' }));
    fireEvent.click(slot.getAllByRole('button', { name:'Edit message' })[1]!);
    await act(async () => { fail(new Error('Edit refused')); });
    expect(within(bubbleEditor(slot)!).queryByRole('alert')).toBeNull();
  });
  // A thread with an earlier and a later own message; `items` changes what the next chat read returns.
  const liveSetup = (editMessage: (input: any) => any) => {
    const first = { ...base, id:'ans_first', question:'First one', questionSeq:3, createdAt:base.createdAt - 1000 }, later = { ...base, id:'ans_later', question:'Later one', questionSeq:7 };
    const state = { items: [later, first] as Item[] };
    return { state, first, later, editMessage, ...setup({ list: () => ({ items: state.items, nextCursor:null }), editMessage }) };
  };
  const editAndSave = async (slot: ReturnType<typeof setup>['slot'], index: number, text: string) => {
    fireEvent.click(slot.getAllByRole('button', { name:'Edit message' })[index]!);
    change(within(bubbleEditor(slot)!).getByRole('textbox', { name:'Edit message' }), { target:{ value:text } });
    fireEvent.click(within(bubbleEditor(slot)!).getByRole('button', { name:'Save' }));
  };
  it('shows the edit at once and keeps it through stale and failed reads until bb\'s replacement is listed', async () => {
    let finish!: (v: object) => void;
    const { slot, recipients, state, later } = liveSetup(vi.fn(() => new Promise(done => { finish = done; })));
    fireEvent.click(await recipients.findByRole('option')); await slot.findByText('Later one');
    await editAndSave(slot, 1, 'Later, edited');
    expect(bubbleEditor(slot)).toBeNull();
    expect(slot.getByText('Later, edited')).toBeTruthy(); expect(slot.getByText('Saving…')).toBeTruthy();
    await act(async () => { finish({ ok:true, operationId:'op', requestSequence:12 }); });
    // The read after Save is stale: the old bubble is still listed, so the edit stays.
    await waitFor(() => expect(slot.getByText('Later, edited')).toBeTruthy());
    // A partial read without the old bubble and without the replacement keeps it too.
    state.items = state.items.filter((i: Item) => i.id !== later.id);
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items']); });
    expect(slot.getByText('Later, edited')).toBeTruthy();
    // bb's replacement is listed: the mark goes.
    state.items = [{ ...later, id:'ans_new', question:'Later, edited', questionSeq:12 }, ...state.items];
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items']); });
    await waitFor(() => expect(slot.queryByText('Saving…')).toBeNull());
    expect(slot.getAllByText('Later, edited')).toHaveLength(1);
  });
  it('says the edit is saved but not shown yet after 30 s, keeps it, and refreshes on request', async () => {
    vi.useFakeTimers({ shouldAdvanceTime:true });
    const { slot, recipients, list } = liveSetup(vi.fn(async () => ({ ok:true, operationId:'op', requestSequence:12 })));
    fireEvent.click(await recipients.findByRole('option')); await slot.findByText('Later one');
    await editAndSave(slot, 0, 'Later, edited');
    await waitFor(() => expect(slot.getByText('Saving…')).toBeTruthy());
    await act(async () => { vi.advanceTimersByTime(31000); });
    await waitFor(() => expect(slot.getByText('Saved, not shown yet')).toBeTruthy());
    expect(slot.getByText('Later, edited')).toBeTruthy();
    const calls = list.mock.calls.length; fireEvent.click(slot.getByRole('button', { name:'Refresh' }));
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(calls));
    vi.useRealTimers();
  });
  it('shows the saved draft\'s text and files while pending, also for a message that had only attachments', async () => {
    const editMessage = vi.fn(() => new Promise(() => {}));
    const pic = { type:'localImage' as const, path:'/pic.png', name:'pic.png' };
    const onlyFile = { ...base, id:'ans_file', question:'', questionSeq:5, attachments:[pic] };
    const { slot, recipients } = setup({ list: () => ({ items:[onlyFile], nextCursor:null }), editMessage }); fireEvent.click(await recipients.findByRole('option'));
    await waitFor(() => expect(slot.getAllByRole('button', { name:'Edit message' })).toHaveLength(1));
    expect(slot.getByText('pic.png')).toBeTruthy();
    fireEvent.click(slot.getByRole('button', { name:'Edit message' }));
    const editor = bubbleEditor(slot)!;
    change(within(editor).getByRole('textbox', { name:'Edit message' }), { target:{ value:'Now with words' } });
    fireEvent.click(within(editor).getByRole('button', { name:'Remove pic.png' }));
    fireEvent.click(within(editor).getByRole('button', { name:'Save' }));
    await waitFor(() => expect(slot.getByText('Now with words')).toBeTruthy());
    expect(slot.queryByText('pic.png')).toBeNull();
  });
  it('drops a later edit awaiting its replacement once an earlier message\'s edit rolls it back', async () => {
    let n = 12;
    const { slot, recipients } = liveSetup(vi.fn(async () => ({ ok:true, operationId:'op', requestSequence:n++ })));
    fireEvent.click(await recipients.findByRole('option')); await slot.findByText('Later one');
    await editAndSave(slot, 1, 'Later, edited');
    await waitFor(() => expect(slot.getByText('Later, edited')).toBeTruthy());
    await editAndSave(slot, 0, 'First, edited');
    await waitFor(() => expect(slot.getByText('First, edited')).toBeTruthy());
    await waitFor(() => expect(slot.queryByText('Later, edited')).toBeNull());
  });
  it('keeps an earlier edit awaiting its replacement when another bubble is saved', async () => {
    let n = 12;
    const { slot, recipients } = liveSetup(vi.fn(async () => ({ ok:true, operationId:'op', requestSequence:n++ })));
    fireEvent.click(await recipients.findByRole('option')); await slot.findByText('Later one');
    await editAndSave(slot, 0, 'First, edited');
    await waitFor(() => expect(slot.getByText('First, edited')).toBeTruthy());
    await editAndSave(slot, 1, 'Later, edited');
    await waitFor(() => expect(slot.getByText('Later, edited')).toBeTruthy());
    expect(slot.getByText('First, edited')).toBeTruthy();
  });
  const busy = () => Object.assign(new Error('HTTP 409: Thread thr_one is still active; the stop did not finish'), { status:409 });
  it('retries a save bb refuses while it finishes a stop, without showing an error', async () => {
    vi.useFakeTimers({ shouldAdvanceTime:true });
    let calls = 0;
    const editMessage = vi.fn(async () => { if (++calls === 1) throw busy(); return { ok:true, operationId:'op', requestSequence:12 }; });
    const { slot, recipients } = liveSetup(editMessage); fireEvent.click(await recipients.findByRole('option')); await slot.findByText('Later one');
    await editAndSave(slot, 1, 'Later, edited');
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    await waitFor(() => expect(editMessage).toHaveBeenCalledTimes(2));
    expect(bubbleEditor(slot)).toBeNull(); expect(slot.getByText('Later, edited')).toBeTruthy();
    expect(new Set(editMessage.mock.calls.map(([input]: any) => input.operationId)).size).toBe(2);
    const [first, second] = editMessage.mock.calls.map(([input]: any) => input) as any[];
    expect(second.expectedRequestSequence).toBe(first.expectedRequestSequence); expect(second.input).toEqual(first.input);
    vi.useRealTimers();
  });
  it('gives up after three retries of a refused save and reopens the editor with the error', async () => {
    vi.useFakeTimers({ shouldAdvanceTime:true });
    const editMessage = vi.fn(async () => { throw busy(); });
    const { slot, recipients } = liveSetup(editMessage); fireEvent.click(await recipients.findByRole('option')); await slot.findByText('Later one');
    await editAndSave(slot, 1, 'Later, edited');
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    await waitFor(() => expect(within(bubbleEditor(slot)!).getByRole('alert').textContent).toContain('still active'));
    expect(editMessage).toHaveBeenCalledTimes(4);
    vi.useRealTimers();
  });
  it('does not retry another 409', async () => {
    const editMessage = vi.fn(async () => { throw Object.assign(new Error('HTTP 409: The message changed'), { status:409 }); });
    const { slot, recipients } = liveSetup(editMessage); fireEvent.click(await recipients.findByRole('option')); await slot.findByText('Later one');
    await editAndSave(slot, 1, 'Later, edited');
    await waitFor(() => expect(within(bubbleEditor(slot)!).getByRole('alert').textContent).toContain('The message changed'));
    expect(editMessage).toHaveBeenCalledTimes(1);
  });
  it('reopens the editor with the edited text and the error when the save fails', async () => {
    const { slot, recipients } = liveSetup(vi.fn(async () => { throw new Error('Edit refused'); }));
    fireEvent.click(await recipients.findByRole('option')); await slot.findByText('Later one');
    await editAndSave(slot, 0, 'Later, edited');
    await waitFor(() => expect(within(bubbleEditor(slot)!).getByRole('alert').textContent).toBe('Edit refused'));
    expect(within(bubbleEditor(slot)!).getByRole('textbox', { name:'Edit message' }).textContent).toBe('Later, edited');
  });
  it('restores the bubble and reports a failed save at the composer when another bubble is being edited', async () => {
    let fail!: (e: Error) => void;
    const { slot, recipients } = liveSetup(vi.fn(() => new Promise((_, reject) => { fail = reject; })));
    fireEvent.click(await recipients.findByRole('option')); await slot.findByText('Later one');
    await editAndSave(slot, 0, 'Later, edited');
    fireEvent.click(slot.getAllByRole('button', { name:'Edit message' })[1]!);
    await act(async () => { fail(new Error('Edit refused')); });
    expect(slot.getByText('Later one')).toBeTruthy(); expect(within(bubbleEditor(slot)!).queryByRole('alert')).toBeNull();
    expect(slot.getAllByRole('alert').some(a => a.textContent === 'Edit refused')).toBe(true);
  });
  it.each([['later', 0, 1, true], ['earlier', 1, 0, false]] as const)('on success while an %s bubble is in edit, closes its editor only if bb removed it', async (_, saveIndex, editIndex, removed) => {
    let finish!: (v: object) => void;
    const { slot, recipients, state, first, later } = liveSetup(vi.fn(() => new Promise(done => { finish = done; })));
    fireEvent.click(await recipients.findByRole('option')); await slot.findByText('Later one');
    await editAndSave(slot, saveIndex, 'Edited');
    fireEvent.click(slot.getAllByRole('button', { name:'Edit message' })[editIndex]!);
    // Saving the first message rolls back the later one; saving the later one leaves the first.
    state.items = removed ? [{ ...first, id:'ans_new', question:'Edited', questionSeq:12 }] : [{ ...later, id:'ans_new', question:'Edited', questionSeq:12 }, first];
    await act(async () => { finish({ ok:true, operationId:'op', requestSequence:12 }); });
    if (removed) {
      await waitFor(() => expect(bubbleEditor(slot)).toBeNull());
      expect(slot.getAllByRole('alert').some(a => a.textContent === 'The message you were editing was removed by the earlier edit.')).toBe(true);
    } else {
      await waitFor(() => expect(slot.queryByText('Saving…')).toBeNull());
      expect(bubbleEditor(slot)).toBeTruthy();
    }
  });
  it('shows an edit error inside the editor and stays in edit mode', async () => {
    const { slot, recipients } = editSetup(vi.fn(async () => { throw new Error('Edit refused'); })); fireEvent.click(await recipients.findByRole('option'));
    await slot.findByText('Question one');
    fireEvent.click(slot.getAllByRole('button', { name:'Edit message' })[0]!);
    fireEvent.click(within(bubbleEditor(slot)!).getByRole('button', { name:'Save' }));
    await waitFor(() => expect(within(bubbleEditor(slot)!).getByRole('alert').textContent).toBe('Edit refused'));
  });
});
it('puts an interim reply above the final answer in the same card, under "Answered below" instead of a clock', async () => {
  const { slot, recipients } = setup({ list: () => ({ items:[late], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  const interim = await slot.findByText('Working on it'), answer = slot.getByText('Final answer'), mark = slot.getByText('Answered below');
  expect(before(mark, interim) && before(interim, answer)).toBe(true);
  expect(slot.queryByLabelText('Interim reply')).toBeNull(); expect(mark.closest('button')).toBeNull();
});
it('drops the interim clock once the owner marks the owed answer as answered', async () => {
  const owed = { ...base, id:'ans_q', status:'deferred' as const, interim:'Working on it', answer:null };
  for (const [item, clock] of [[owed, true], [{ ...owed, status:'answered' as const, answerSource:'user' as const }, false]] as const) {
    const { slot, recipients } = setup({ list: () => ({ items:[{ ...base, id:'ans_next', question:'Next one', createdAt:base.createdAt + 1000 }, item], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
    await slot.findByText('Working on it');
    expect(!!slot.queryByLabelText('Interim reply')).toBe(clock);
    cleanup();
  }
});
it('splits a late answer from its question when an update arrived in between', async () => {
  const { slot, recipients } = setup({ list: () => ({ items:[late, between], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('Final answer');
  const question = document.querySelector('[data-history-ids="ans_q"]')!, update = document.querySelector('[data-history-ids="ans_upd"]')!, answer = document.querySelector('[data-history-ids="ans_q:answer"]')!;
  expect(before(question, update) && before(update, answer)).toBe(true);
  expect(question.textContent).toContain('Working on it'); expect(question.textContent).not.toContain('Final answer');
  // "Answered below" carries the arrow; the interim reply under it drops the clock that would repeat it.
  expect(within(question as HTMLElement).queryByLabelText('Interim reply')).toBeNull();
  expect(within(answer as HTMLElement).queryByText('Working on it')).toBeNull();
  fireEvent.click(within(question as HTMLElement).getByRole('button', { name:'Answered below' }));
  await waitFor(() => expect(answer.hasAttribute('data-flash')).toBe(true));
  fireEvent.click(within(answer as HTMLElement).getByRole('button', { name:'Deferred question' }));
  await waitFor(() => expect(question.hasAttribute('data-flash')).toBe(true));
  expect(within(answer as HTMLElement).getByRole('button', { name:'More' })).toBeTruthy(); expect(within(question as HTMLElement).queryByRole('button', { name:'More' })).toBeNull();
});
it('splits a late answer only when a message falls strictly between, whatever order the marks come in', () => {
  const mine = (id: string, createdAt: number, answeredAt: number) => ({ ...base, id, createdAt, answeredAt });
  const parts = (...items: Item[]) => conversation(items.map(item => [item]), false).entries.flatMap(({ group, part }) => part === 'question' ? [group[0]!.id] : []);
  // Marks on the question's or the answer's own instant do not come between them.
  expect(parts(mine('ans_a', 1, 4), mine('ans_b', 1, 1), mine('ans_c', 4, 4))).toEqual([]);
  // ans_a's late answer puts the largest mark first; the others are still found between their own question and answer.
  expect(parts(mine('ans_a', 1, 100), mine('ans_b', 2, 8), mine('ans_c', 5, 5), mine('ans_d', 20, 30))).toEqual(['ans_a', 'ans_b']);
});
it('reads each history row box at most once in a scroll frame and keeps the place by the top row', async () => {
  const items = Array.from({ length:20 }, (_, i) => ({ ...base, id:`ans_${i}`, question:`Question ${i}`, createdAt:1000 + 2 * i, answeredAt:1001 + 2 * i })).reverse();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  let reads = 0, scrolled = 1400;
  for (const [name, value] of [['clientHeight', 500], ['clientWidth', 400], ['scrollHeight', 2000]] as const) vi.spyOn(HTMLElement.prototype, name, 'get').mockReturnValue(value);
  // The rows move with the scroll offset, clamped to the content as in a browser.
  const offsets = [
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(() => scrolled),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation((value: number) => { scrolled = Math.min(value, 1500); }),
  ];
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const row = this.closest<HTMLElement>('[data-history-ids]'); if (row === this) reads++;
    const top = row ? Number(row.dataset.historyIds!.split('_')[1]) * 100 - scrolled : 0;
    return { top, bottom:top + (row ? 100 : 500), left:0, right:400, width:400, height:row ? 100 : 500 } as DOMRect;
  });
  try {
    const { slot, recipients } = setup({ list: () => ({ items, nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
    await waitFor(() => expect(slot.container.querySelectorAll('[aria-label=History] [data-history-ids]')).toHaveLength(20));
    const view = slot.container.querySelector('[aria-label=History]')!.closest('.overflow-auto') as HTMLElement;
    const frame = () => act(async () => { await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))); });
    await frame(); fireEvent.wheel(view); await frame();
    scrolled = 1410; view.scrollTop = 1410; reads = 0; fireEvent.scroll(view); await frame();
    expect(reads).toBeLessThanOrEqual(21); // as 0.32.1: each row once, and the last one for Scroll to latest
    const saved = () => JSON.parse(localStorage.getItem('bb-plugin-answers:page:scroll')!).thr_one;
    await waitFor(() => expect(saved()).toMatchObject({ anchor:'ans_14', offset:-10 }));
    // A reflow before the place is saved brings another row to the top, with no scroll frame to note it.
    fireEvent.scroll(view); await frame(); scrolled = 1630;
    await waitFor(() => expect(saved()).toMatchObject({ anchor:'ans_16', offset:-30 }));
  } finally { offsets.forEach(spy => spy.mockRestore()); vi.unstubAllGlobals(); }
});
it('keeps an immediately answered question paired', async () => {
  const quick = { ...late, interim:null, answeredAt:asked + minute };
  const { slot, recipients } = setup({ list: () => ({ items:[between, quick], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('Final answer');
  expect(document.querySelector('[data-history-ids="ans_q"]')!.textContent).toContain('Final answer');
  expect(document.querySelector('[data-history-ids="ans_q:answer"]')).toBeNull(); expect(slot.queryByText('Answered below')).toBeNull();
});
it('keeps a quoted message and its answer together when an agent question is displayed later', async () => {
  const quoted = { ...late, question:'> Earlier context\n\nCan you summarize the result?', interim:null };
  const question = { ...between, id:'ans_agent_question', kind:'for_me' as const, status:'replied' as const,
    question:'Should I write a follow-up?', answer:'Yes', answerSource:'user' as const, answeredAt:asked + 30 * minute };
  const { slot, recipients } = setup({ list: () => ({ items:[question, quoted], nextCursor:null }) });
  fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('Final answer');
  const exchange = slot.container.querySelector('[data-history-ids="ans_q"]')!;
  const laterQuestion = slot.container.querySelector('[data-history-ids="ans_agent_question"]')!;
  expect(exchange.textContent).toContain('Can you summarize the result?');
  expect(exchange.textContent).toContain('Final answer');
  expect(before(exchange, laterQuestion)).toBe(true);
  expect(slot.queryByText('Answered below')).toBeNull();
  expect(slot.container.querySelector('[data-history-ids="ans_q:answer"]')).toBeNull();
});
it('shows only the quoted answer while its question is beyond the loaded window, and the question once loaded', async () => {
  const { slot, recipients } = setup({ list: input => input.cursor ? { items:[], nextCursor:null } : { items:[late, between], nextCursor:`${between.createdAt}|ans_upd` } }); fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('Final answer');
  expect(document.querySelector('[data-history-ids="ans_q"]')).toBeNull();
  expect(within(document.querySelector('[data-history-ids="ans_q:answer"]') as HTMLElement).getByRole('button', { name:'Deferred question' })).toBeTruthy();
  fireEvent.click(slot.getByRole('button', { name:'Load earlier' }));
  await waitFor(() => expect(document.querySelector('[data-history-ids="ans_q"]')).not.toBeNull());
});
const quiet = (n: number, answer: string, asks = false) => ({ ...between, id:`ans_u${n}`, answer, asks, createdAt:asked + n * minute, answeredAt:asked + n * minute });
// The owner's later message, so the quiet run is not the chat's latest message (that one always shows in full).
const after = { ...base, id:'ans_after', question:'Thanks', createdAt:asked + 9 * minute, answeredAt:asked + 9 * minute };
it('puts a message that joined the turn answering the owner right after the owner\'s message and its answer', async () => {
  const { conversation } = await import('./inbox');
  const mine = { ...base, id:'ans_mine', turnId:'turn-1', status:'waiting', answer:null, answerSeq:null, createdAt:asked, answeredAt:null };
  const joined = { ...between, id:'ans_joined', turnId:'turn-1', answer:null, createdAt:asked + minute, answeredAt:asked + minute };
  const other = { ...between, id:'ans_other', turnId:null, answer:null, createdAt:asked + 2 * minute, answeredAt:asked + 2 * minute };
  const shape = (entries: any[]) => entries.map(e => `${e.part ?? ''}${e.group.map((i: any) => i.id).join('+')}`);
  expect(shape(conversation([[mine], [joined], [other]] as any, false, [], false, null, false).entries)).toEqual(['ans_mine', 'ans_joined', 'ans_other']);
  const done = { ...mine, status:'answered', answer:'Answer', answerSeq:9, answeredAt:asked + 3 * minute };
  expect(shape(conversation([[done], [joined]] as any, false, [], true, null, false).entries)).toEqual(['ans_mine', 'ans_joined']);
  const replied = { ...joined, id:'ans_replied', answer:'Steer reply', answeredAt:done.answeredAt };
  expect(shape(conversation([[done], [replied]] as any, false, [], true, null, false).entries)).toEqual(['ans_mine', 'ans_replied']);
});
it('puts an answered agent question right above the owner\'s quoting answer and never splits the answer by its answered time', async () => {
  const { conversation } = await import('./inbox');
  // The question is recorded as answered after the delivered reply was created, so its time is later than the reply's.
  const ask = { ...base, id:'ans_ask', kind:'for_me' as const, status:'replied' as const, question:'Ship it today?', answer:'Yes', answerSeq:null, createdAt:10, answeredAt:105 };
  const mine = { ...base, id:'ans_mine', turnId:'turn-1', status:'waiting', question:'> Ship it today?\n\nYes', answer:null, answerSeq:null, createdAt:100, answeredAt:null };
  const shape = (entries: any[]) => entries.map(e => `${e.part ?? ''}${e.group.map((i: any) => i.id).join('+')}${e.paired ? '!' : ''}`);
  expect(shape(conversation([[ask], [mine]] as any, false, [], false, null, false).entries)).toEqual(['ans_ask', 'ans_mine!']);
  const done = { ...mine, status:'answered', answer:'Done', answerSeq:9, answeredAt:200 };
  expect(shape(conversation([[ask], [done]] as any, false, [], true, null, false).entries)).toEqual(['ans_ask', 'ans_mine!']);
  // An unrelated message between the owner's answer and the reply splits the answer, but not at the question's time.
  const other = { ...between, id:'ans_other', createdAt:150, answeredAt:150 };
  expect(shape(conversation([[ask], [done], [other]] as any, false, [], true, null, false).entries)).toEqual(['ans_ask', 'questionans_mine!', 'ans_other', 'answerans_mine']);
  expect(shape(conversation([[ask], [other], [done]] as any, false, [], true, null, false).entries)).toEqual(['ans_ask', 'questionans_mine!', 'ans_other', 'answerans_mine']);
  // At the page edge (earlier pages exist) an owner's message carried back leaves its question here, so they do not pair.
  const edge = { ...between, id:'ans_edge', createdAt:150, answeredAt:150 };
  expect(shape(conversation([[edge], [ask], [done]] as any, true, [], true, null, false).entries)).toEqual(['ans_ask', 'ans_edge', 'answerans_mine']);
  // A quote of another question does not pair.
  const stranger = { ...mine, question:'> Something else entirely\n\nYes' };
  expect(shape(conversation([[ask], [stranger]] as any, false, [], false, null, false).entries)).toEqual(['ans_mine', 'ans_ask']);
});
it('keeps a message that joined the owner\'s turn at its own time when other messages came after the question, so the New divider is not far above them', async () => {
  const { conversation } = await import('./inbox');
  const mine = { ...base, id:'ans_mine', turnId:'turn-1', status:'answered', answer:'Answer', answerSeq:9, createdAt:asked, answeredAt:asked + 9 * minute, readAt:1 };
  const other = { ...between, id:'ans_other', turnId:'turn-2', answer:null, createdAt:asked + minute, answeredAt:asked + minute, readAt:1 };
  const joined = { ...between, id:'ans_joined', turnId:'turn-1', answer:null, createdAt:asked + 5 * minute, answeredAt:asked + 5 * minute, readAt:null };
  const shape = (entries: any[]) => entries.map(e => `${e.part ?? ''}${e.group.map((i: any) => i.id).join('+')}`);
  expect(shape(conversation([[other], [mine], [joined]] as any, false, [], false, null, false).entries)).toEqual(['question' + 'ans_mine', 'ans_other', 'ans_joined', 'answerans_mine']);
  // Still waiting (no split), and a message with no turn blocks like one of another turn.
  const waiting = { ...mine, status:'waiting', answer:null, answerSeq:null, answeredAt:null };
  expect(shape(conversation([[waiting], [other], [joined]] as any, false, [], false, null, false).entries)).toEqual(['ans_mine', 'ans_other', 'ans_joined']);
  expect(shape(conversation([[waiting], [{ ...other, turnId:null }], [joined]] as any, false, [], false, null, false).entries)).toEqual(['ans_mine', 'ans_other', 'ans_joined']);
});
it('opens a chat with the New divider right above the unread message that joined the owner\'s turn, below the read messages that came before it', async () => {
  const mine = { ...base, id:'ans_mine', turnId:'turn-1', status:'answered', answer:'Answer', answerSeq:9, createdAt:asked, answeredAt:asked + 9 * minute, readAt:1 };
  const other = { ...base, id:'ans_other', question:'Other question', questionSeq:3, turnId:'turn-2', answer:'Other answer', answerSeq:4, createdAt:asked + minute, answeredAt:asked + minute, readAt:1 };
  const joined = { ...between, id:'ans_joined', turnId:'turn-1', answer:null, createdAt:asked + 5 * minute, answeredAt:asked + 5 * minute, readAt:null };
  const { slot, recipients } = setup({ list: () => ({ items:[mine, joined, other], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  await slot.findByRole('list', { name:'History' });
  await waitFor(() => expect(document.querySelector('[data-new]')).not.toBeNull());
  const order = Array.from(document.querySelectorAll('[data-new], [data-history-ids]')).flatMap(node => node.hasAttribute('data-new') ? ['new'] : node.getAttribute('data-history-ids')!.split(' '));
  expect(order.indexOf('new')).toBe(order.indexOf('ans_joined') - 1); expect(order.indexOf('ans_other')).toBeLessThan(order.indexOf('new'));
});
it('does not fold the last update shown in full back into its group when a turn starts (a queued message sent)', async () => {
  const { conversation } = await import('./inbox');
  const run = [[quiet(1, 'One')], [quiet(2, 'Two')], [quiet(3, 'Long final report')]] as any;
  const shape = (entries: any[]) => entries.map(e => e.updates ? `group ${e.group.length}` : e.group[0].id);
  expect(shape(conversation(run, false, [], true).entries)).toEqual(['group 2', 'ans_u3']);
  expect(shape(conversation(run, false, [], false, 'ans_u3').entries)).toEqual(['group 2', 'ans_u3']);
  expect(shape(conversation(run, false, [], false, null).entries)).toEqual(['group 3']);
});
it('keeps the last update open in the chat when the agent starts working again', async () => {
  const idle = { id:'thr_one', title:'One', projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'idle', runtimeStatus:'idle', queuedWork:'none', hasPendingInteraction:false, indicator:'none', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false }, environment:{ id:'env', path:'/x' } };
  const { slot, recipients } = setup({ sidebarThreads:{ threads:[idle], projects:[] }, list: () => ({ items:[quiet(3, 'Long final report'), quiet(2, 'Second report'), quiet(1, 'First report')], nextCursor:null }) });
  fireEvent.click(await recipients.findByRole('option', { name:/One/ }));
  await waitFor(() => expect(document.querySelector('[data-history-ids="ans_u3"]')).not.toBeNull());
  try {
    sidebarOverride.threads = [{ ...idle, status:'active', runtimeStatus:'active', indicator:'runtime' }];
    slot.rerender(<Inbox />);
    await act(async () => { await Promise.resolve(); });
    expect(document.querySelector('[data-history-ids="ans_u3"]')).not.toBeNull();
  } finally { sidebarOverride.threads = undefined; }
});
it('keeps the latest quiet update in its group while the chat still works', async () => {
  const idle = { projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'idle', runtimeStatus:'idle', queuedWork:'none', hasPendingInteraction:false, indicator:'none', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false }, environment:{ id:'env', path:'/x' } };
  const { slot, recipients } = setup({ sidebarThreads: { threads:[{ ...idle, id:'thr_one', title:'One' }, { ...idle, id:'thr_kid', parentThreadId:'thr_one', status:'active', runtimeStatus:'active', indicator:'runtime' }], projects:[] }, list: () => ({ items:[quiet(3, 'Third report'), quiet(2, 'Second report'), quiet(1, 'First report')], nextCursor:null }) });
  fireEvent.click(await recipients.findByRole('option', { name:/One/ }));
  await slot.findByRole('button', { name:/3 background updates/ });
  expect(document.querySelector('[data-history-ids="ans_u3"]')).toBeNull();
});
it('keeps the chat\'s latest message, a quiet update after a run of them, in full outside the group', async () => {
  const { slot, recipients } = setup({ list: () => ({ items:[quiet(3, 'Final report'), quiet(2, 'Second report'), quiet(1, 'First report')], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('Final report');
  expect(Array.from(document.querySelectorAll('[data-update-group]'), node => node.getAttribute('data-history-ids'))).toEqual(['ans_u1 ans_u2']);
  expect(document.querySelector('[data-history-ids="ans_u3"]')).not.toBeNull();
});
it('collapses consecutive quiet updates into one group with a preview of the latest, and expands it on click', async () => {
  const { slot, recipients } = setup({ list: () => ({ items:[after, quiet(3, 'Third **report**'), quiet(2, 'Second report'), quiet(1, 'First report')], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  const toggle = await slot.findByRole('button', { name:/3 background updates/ });
  expect(document.querySelectorAll('[data-update-group]')).toHaveLength(1); expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(document.querySelector('[data-history-ids="ans_u1 ans_u2 ans_u3"]')).not.toBeNull();
  expect(slot.getByText('Third report')).toBeTruthy(); expect(slot.queryByText('First report')).toBeNull();
  fireEvent.click(toggle);
  expect(await slot.findByText('First report')).toBeTruthy(); expect(slot.getByText('Second report')).toBeTruthy(); expect(toggle.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(slot.getByRole('button', { name:'Collapse background updates' }));
  expect(toggle.getAttribute('aria-expanded')).toBe('false'); expect(slot.queryByText('First report')).toBeNull();
});
it('keeps the conversation up when an older page lands before the newest (cache on return)', async () => {
  const { unbroken } = await import('./inbox') as any;
  const a = { items:[base], nextCursor:'1|ans_one' }, b = { items:[], nextCursor:null }, sparse: any[] = []; sparse[1] = b;
  expect(unbroken([...sparse])).toEqual([]); expect(unbroken([a, undefined, b])).toEqual([a]); const whole = [a, b]; expect(unbroken(whole)).toBe(whole);
});
it('loads earlier pages by itself while the loaded window holds only quiet updates', async () => {
  const { recipients, list } = setup({ list: input => input.cursor ? { items:[base], nextCursor:null } : { items:[quiet(2, 'Second report'), quiet(1, 'First report')], nextCursor:'1|ans_u1' } }); fireEvent.click(await recipients.findByRole('option'));
  await waitFor(() => expect(list.mock.calls.some(([input]: any[]) => input.cursor === '1|ans_u1')).toBe(true));
});
it('walks the robot under a plugin\'s message while the agent works on it (a Work Board report, a CI notice)', async () => {
  const update = { ...base, id:'ans_plug', kind:'update' as const, status:'waiting' as const, question:'**EXA-1 · READY** from a lead', questionSeq:null, answer:null, answerSeq:null, trigger:{ kind:'plugin' as const, sourceId:'work-board', sourceTitle:null } };
  const { slot, recipients } = setup({ list: () => ({ items:[update], nextCursor:null }) });
  fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText(/READY/);
  expect(within(document.querySelector('[data-history-ids="ans_plug"]') as HTMLElement).getByRole('img', { name:'Working on the message' })).toBeTruthy();
});
it('quotes the message a plugin sent under its caption, like another thread\'s, the reply below', async () => {
  const update = { ...base, id:'ans_plug', kind:'update' as const, question:'**CI Dashboard** · `Deploy finished` main\n- Run: 42', questionSeq:null, answer:'Deployed', answerSeq:7, trigger:{ kind:'plugin' as const, sourceId:'delivery-dashboard', sourceTitle:null } };
  const { slot, recipients } = setup({ list: () => ({ items:[update], nextCursor:null }) });
  fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('Deployed');
  const quote = document.querySelector('[data-history-ids="ans_plug"] [data-agent-message]') as HTMLElement;
  expect(quote.textContent).toContain('Deploy finished'); expect(quote.textContent).toContain('Run: 42');
  expect(document.querySelector('[data-history-ids="ans_plug"] [data-update-caption]')).toBeTruthy();
  expect(document.querySelector('[data-history-ids="ans_plug"] [data-bubble-row]')).toBeNull();
});
it('names the plugin as "Message from" its pill and drops the plugin\'s own leading tag', async () => {
  const update = { ...base, id:'ans_plug', kind:'update' as const, question:'[answers] Call `agent_hub_report` now.', questionSeq:null, answer:'Done', answerSeq:7, trigger:{ kind:'plugin' as const, sourceId:'agent-hub', sourceTitle:null } };
  const { slot, recipients } = setup({ list: () => ({ items:[update], nextCursor:null }), // The brand list is cached per module, so it also carries the brand a later test reads.
    plugins: { list: async () => ({ plugins:[{ id:'agent-hub', name:'Agent Hub', icon:'MessageQuestion' }, { id:'concurrency-limit', name:'Concurrency limit', icon:'Gauge' }] }) } });
  fireEvent.click(await recipients.findByRole('option'));
  await waitFor(() => expect(document.querySelector('[data-history-ids="ans_plug"] [data-update-caption]')?.textContent).toMatch(/^Message from Agent Hub/));
  expect(document.querySelector('[data-history-ids="ans_plug"] [data-agent-message]')?.textContent).toBe('Call `agent_hub_report` now.');
});
it('keeps an opened updates group open after leaving the screen and coming back', async () => {
  const list = () => ({ items:[after, quiet(3, 'Third report'), quiet(2, 'Second report'), quiet(1, 'First report')], nextCursor:null });
  const first = setup({ list }); fireEvent.click(await first.recipients.findByRole('option'));
  fireEvent.click(await first.slot.findByRole('button', { name:/3 background updates/ }));
  expect(await first.slot.findByText('First report')).toBeTruthy();
  first.slot.unmount?.(); cleanup();
  const again = setup({ list }); fireEvent.click(await again.recipients.findByRole('option'));
  expect(await again.slot.findByText('First report')).toBeTruthy();
  expect((await again.slot.findByRole('button', { name:/3 background updates/ })).getAttribute('aria-expanded')).toBe('true');
});
it('keeps an update that asks the owner as a full message that splits the run', async () => {
  const { slot, recipients } = setup({ list: () => ({ items:[after, quiet(5, 'Five'), quiet(4, 'Four'), quiet(3, 'Merge now?', true), quiet(2, 'Two'), quiet(1, 'One')], nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('Merge now?');
  expect(Array.from(document.querySelectorAll('[data-update-group]'), node => node.getAttribute('data-history-ids'))).toEqual(['ans_u1 ans_u2', 'ans_u4 ans_u5']);
  expect(document.querySelector('[data-history-ids="ans_u3"] [data-update-group]')).toBeNull();
});
it('shows an update as the agent message under a caption naming the finished child, without an owner bubble', async () => {
  const child = { id:'thr_child', title:'Child task', projectId:'pr_one', parentThreadId:'thr_one', parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'idle', runtimeStatus:'idle', queuedWork:'none', hasPendingInteraction:false, indicator:'none', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false }, environment:{ id:'env', path:'/x' } };
  const update = { ...base, id:'ans_upd', kind:'update' as const, question:'[bb system] @thread:thr_child completed: ok', questionSeq:null, answer:'Child report', answerSeq:7, trigger:{ kind:'system' as const, sourceId:'thr_child' } };
  const { slot, recipients } = setup({ list: () => ({ items:[update], nextCursor:null }), sidebarThreads: { threads:[child], projects:[] } });
  fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('Child report');
  const card = document.querySelector('[data-history-ids="ans_upd"]')!, caption = card.querySelector('[data-update-caption]')!;
  expect(caption.textContent).toMatch(/^Child task finished/);
  expect(caption.querySelector('.text-destructive')).toBeNull();
  expect(within(caption as HTMLElement).getByRole('link', { name:'Child task' }).getAttribute('href')).toBe('/projects/pr_one/threads/thr_child');
  expect(slot.queryByText(/bb system/)).toBeNull();
  expect(within(card as HTMLElement).queryByRole('button', { name:'Reply' })).toBeNull();
});
it.each([
  ['@thread:thr_child failed.', 'failed'],
  ['@thread:thr_child completed.\n@thread:thr_other failed.', '· 1 failed'],
])('highlights a historical child failure in the parent chat', async (notice, outcome) => {
  const update = { ...base, id:'ans_failure_notice', kind:'update' as const, question:`[bb system]\n\n${notice}\n\nReview the thread.`, questionSeq:null, answer:null, answerSeq:null, trigger:{ kind:'system' as const, sourceId:null } };
  const routine = { ...update, id:'ans_routine', question:'Routine update', trigger:null, answer:'All clear', answerSeq:8 };
  const { slot, recipients } = setup({ list: () => ({ items:[routine, update], nextCursor:null }) });
  fireEvent.click(await recipients.findByRole('option'));
  const marker = await slot.findByText(outcome);
  expect(marker.classList.contains('text-destructive')).toBe(true);
  expect(marker.closest('[data-update-caption]')?.querySelector('[data-icon="CircleX"]')?.classList.contains('text-destructive')).toBe(true);
});
it('shows Reply only on agent questions and keeps open ones out of the conversation', async () => {
  const open = { ...base, id:'ans_open', kind:'for_me' as const, status:'open' as const, question:'Still open?', answer:null, answerSeq:null, options:['Yes'] };
  const agentQuestion = { ...open, id:'ans_agent', status:'replied' as const, question:'Choose?', answer:'Yes' };
  const { slot, recipients } = setup({ list: () => ({ items:[open, agentQuestion, base], nextCursor:null }) });
  fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('Choose?');
  expect(within(document.querySelector('[data-history-ids="ans_one"]')!).queryByRole('button', { name:'Reply' })).toBeNull();
  expect(within(document.querySelector('[data-history-ids="ans_agent"]')!).getByRole('button', { name:'Reply' })).toBeTruthy();
  expect(within(slot.getByRole('list', { name:'History' })).queryByText('Still open?')).toBeNull();
});
it('keeps the contact list and hides the previous conversation while switching', async () => {
  let release!: () => void;
  const two = { ...one, threadId:'thr_two', threadTitle:'Two', preview:'Answer two' };
  const { slot, recipients } = setup({ recipients:[one, two], list: (input: any) => input.threadId === 'thr_two' && input.view !== 'for_me'
    ? new Promise(resolve => { release = () => resolve({ items:[{ ...base, id:'ans_two', threadId:'thr_two', question:'Question two', answer:'Answer two' }], nextCursor:null }); })
    : { items:[base], nextCursor:null } });
  fireEvent.click((await recipients.findAllByRole('option'))[0]!);
  expect(await slot.findByText('Question one')).toBeTruthy();
  fireEvent.click(recipients.getAllByRole('option')[1]!);
  expect(recipients.getAllByRole('option')).toHaveLength(2);
  expect(slot.getByText('Question one').closest('[inert]')).toBeTruthy();
  await act(async () => { release(); });
  expect(await slot.findByText('Question two')).toBeTruthy();
  expect(slot.getByText('Question one').closest('[inert]')).toBeTruthy();
});
it('wraps a contact in bb’s thread menu when bb lists the thread', async () => {
  const idle = { projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'idle', runtimeStatus:'idle', queuedWork:'none', hasPendingInteraction:false, indicator:'none', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false }, environment:{ id:'env', path:'/x' } };
  // A collapsed contact represents its own thread, even while a child runs.
  const thread = { ...idle, id:'thr_one' } as any, child = { ...idle, id:'thr_child', parentThreadId:'thr_one', runtimeStatus:'active', indicator:'runtime' } as any;
  const slot = renderSlot({ component: Inbox }, {}, { rpc: { recipients: () => ({ recipients: [one, { ...one, threadId:'thr_other', threadTitle:'Other' }] }), list: () => ({ items:[base], nextCursor:null }) }, sidebarThreads: { threads:[thread, child] } } as any);
  const menus = await slot.findAllByTestId('bb-thread-actions-context-menu');
  expect(menus.map(menu => menu.getAttribute('data-thread-id'))).toEqual(['thr_one']);
  expect(within(menus[0]!).getByRole('option').textContent).toContain('One');
  expect(within(within(slot.container).getByRole('listbox', { name:'Recipients' })).getAllByRole('option')).toHaveLength(2);
  expect(within(menus[0]!).getByRole('option').querySelector('[data-thread-status-glyph]')).toBeNull();
});
it('groups contacts under project headers when the setting is on', async () => {
  const rows = [{ ...one, threadId:'thr_a', threadTitle:'A', projectId:'pa', projectName:'Acme' }, { ...one, threadId:'thr_b', threadTitle:'B', projectId:'pb', projectName:'Plugins' }, { ...one, threadId:'thr_c', threadTitle:'C', projectId:'pa', projectName:'Acme' }];
  const slot = renderSlot({ component: Inbox }, {}, { rpc: { getPreferences: () => ({ groupByProject: true }), recipients: () => ({ recipients: rows }), list: () => ({ items:[], nextCursor:null }) } } as any);
  const list = slot.getByRole('listbox', { name:'Recipients' });
  await within(list).findAllByRole('option');
  expect(Array.from(list.querySelectorAll('button[aria-expanded], [role=option]')).map(node => node.tagName === 'BUTTON' && node.getAttribute('role') !== 'option' ? node.textContent : node.querySelector('.truncate')!.textContent)).toEqual(['Acme', 'A', 'C', 'Plugins', 'B']);
});
it('starts a new thread in a project from its header', async () => {
  const rows = [{ ...one, threadId:'thr_a', threadTitle:'A', projectId:'pa', projectName:'Acme' }];
  const slot = renderSlot({ component: Inbox }, {}, { rpc: { getPreferences: () => ({ groupByProject: true }), recipients: () => ({ recipients: rows }), list: () => ({ items:[], nextCursor:null }) } } as any);
  fireEvent.click(await slot.findByRole('button', { name:'New thread in Acme' }));
  expect(slot.inspection.navigateCalls).toContainEqual({ method:'toCompose', options:{ projectId:'pa', focusPrompt:true } });
});
it('resizes the contact column with the keyboard and remembers the width', async () => {
  const { slot } = setup();
  const handle = slot.getByRole('separator', { name:'Resize contacts' });
  expect(handle.getAttribute('aria-valuenow')).toBe('230');
  fireEvent.keyDown(handle, { key:'ArrowRight' });
  expect(handle.getAttribute('aria-valuenow')).toBe('246');
  await waitFor(() => expect(localStorage.getItem('bb-plugin-answers:page:contacts-width')).toBe('246'));
  for (let i = 0; i < 40; i++) fireEvent.keyDown(handle, { key:'ArrowLeft' });
  expect(handle.getAttribute('aria-valuenow')).toBe('170');
  fireEvent.doubleClick(handle);
  expect(handle.getAttribute('aria-valuenow')).toBe('230');
});

it('orders project groups and saves a dragged order in plugin settings', async () => {
  const rows = [{ ...one, threadId:'thr_a', threadTitle:'A', projectId:'pa', projectName:'Acme' }, { ...one, threadId:'thr_b', threadTitle:'B', projectId:'pb', projectName:'Plugins' }];
  const setPreferences = vi.fn(() => ({ ok:true }));
  const slot = renderSlot({ component: Inbox }, {}, { rpc: { getPreferences: () => ({ groupByProject: true, projectOrder: 'gone,pb' }), recipients: () => ({ recipients: rows }), list: () => ({ items:[], nextCursor:null }), setPreferences }, sidebarThreads: { threads: [], projects: [{ id:'personal', name:'Personal', isPersonal:true }, { id:'pb', name:'Plugins', isPersonal:false }, { id:'pa', name:'Acme', isPersonal:false }] } } as any);
  const list = slot.getByRole('listbox', { name:'Recipients' });
  await within(list).findAllByRole('option');
  const headers = () => Array.from(list.querySelectorAll('button[aria-expanded]')).map(node => node.textContent);
  expect(headers()).toEqual(['Plugins', 'Acme']);
  fireEvent.dragStart(within(list).getByText('Acme'), { dataTransfer: { setData: () => {}, effectAllowed: '' } });
  const plugins = within(list).getByRole('group', { name:'Plugins' });
  fireEvent.dragOver(plugins, { clientY: -1 });
  fireEvent.drop(plugins, { clientY: -1 });
  expect(headers()).toEqual(['Acme', 'Plugins']);
  await waitFor(() => expect(setPreferences).toHaveBeenCalledWith({ projectOrder:'pa,pb' }));
});

it('shows a pending bubble until the matching newest item arrives, and skips drafts', async () => {
  let items = [base];
  const { slot, recipients } = setup({ list: () => ({ items, nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  const editor = await slot.findByRole('textbox', { name:'Send message' });
  change(editor, { target:{ value:'New message' } }); fireEvent.click(slot.getByRole('button', { name:'Send message' }));
  expect(slot.container.textContent).not.toContain('Sending…'); expect(slot.getAllByText('New message').length).toBeGreaterThan(0);
  items = [{ ...base, id:'ans_new', question:'New message' }, base];
  await act(async () => { fireEvent.click(recipients.getByRole('option')); });
  await waitFor(() => expect(slot.queryByText('Sending…')).toBeNull());
  change(editor, { target:{ value:'Draft only' } }); fireEvent.click(slot.getByRole('button', { name:'More send options' })); fireEvent.click(slot.getByRole('menuitem', { name:'Save draft' }));
  expect(slot.queryByText('Sending…')).toBeNull();
});
it('empties the composer on Send at once and shows the message before bb answers', async () => {
  let resolve!: (value: object) => void;
  const { slot, recipients } = setup({ send: () => new Promise(done => { resolve = done; }) }); fireEvent.click(await recipients.findByRole('option'));
  const editor = await slot.findByRole('textbox', { name:'Send message' }); change(editor, { target:{ value:'Right away' } }); fireEvent.click(slot.getByRole('button', { name:'Send message' }));
  expect(editor.textContent).toBe(''); expect(slot.getByText('Right away')).toBeTruthy();
  await act(async () => { resolve({ ok:true, delivery:'sent' }); });
  expect(editor.textContent).toBe('');
});
it('shows a message bb will queue in the queue card at once, until the queue brings its row', async () => {
  const thread = { id:'thr_one', title:'One', projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'active', runtimeStatus:'active', queuedWork:'none', hasPendingInteraction:false, indicator:'runtime', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false }, environment:{ id:'env', path:'/x' } };
  let resolve!: (value: object) => void, rows: object[] = [];
  const { slot, recipients } = setup({ sidebarThreads: { threads:[thread], projects:[] }, send: () => new Promise(done => { resolve = done; }), queuedMessages: { list: () => Promise.resolve(rows) } }); fireEvent.click(await recipients.findByRole('option'));
  const editor = await slot.findByRole('textbox', { name:'Send message' }); change(editor, { target:{ value:'Later one' } }); fireEvent.click(slot.getByRole('button', { name:'Send message' }));
  expect(editor.textContent).toBe('');
  await waitFor(() => expect(slot.container.querySelector('[data-queue-pending]')?.textContent).toBe('Later one'));
  rows = [{ id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Later one', mentions:[] }], createdAt:Date.now(), updatedAt:1 }];
  await act(async () => { resolve({ ok:true, delivery:'queued' }); });
  await waitFor(() => expect(slot.container.querySelector('[data-queue-row="q1"]')).toBeTruthy());
  expect(slot.container.querySelector('[data-queue-pending]')).toBeNull();
});
it('drops the queue placeholder once bb delivers the message, even before a queue read lists it', async () => {
  const thread = { id:'thr_one', title:'One', projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'active', runtimeStatus:'active', queuedWork:'none', hasPendingInteraction:false, indicator:'runtime', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false }, environment:{ id:'env', path:'/x' } };
  let resolve!: (value: object) => void, items: Item[] = [base];
  const { slot, recipients } = setup({ sidebarThreads: { threads:[thread], projects:[] }, send: () => new Promise(done => { resolve = done; }), queuedMessages: { list: () => Promise.resolve([]) }, list: () => ({ items, nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  const editor = await slot.findByRole('textbox', { name:'Send message' }); change(editor, { target:{ value:'Later one' } }); fireEvent.click(slot.getByRole('button', { name:'Send message' }));
  await waitFor(() => expect(slot.container.querySelector('[data-queue-pending]')?.textContent).toBe('Later one'));
  // bb queued it, then took it into the next turn before any queue read saw it listed.
  items = [itemSchema.parse({ ...base, id:'ans_later', question:'Later one', questionSeq:5, status:'waiting', answer:null, answerSeq:null, createdAt:Date.now(), updatedAt:Date.now() }), base];
  await act(async () => { resolve({ ok:true, delivery:'queued' }); });
  await waitFor(() => expect(slot.container.querySelector('[data-queue-pending]')).toBeNull());
  expect(slot.getAllByText('Later one')).toHaveLength(1);
});
it('drops the pending bubble when bb queues the message, since the queue card shows it', async () => {
  const { slot, recipients } = setup({ send: () => Promise.resolve({ ok:true, delivery:'queued' }) }); fireEvent.click(await recipients.findByRole('option'));
  change(await slot.findByRole('textbox', { name:'Send message' }), { target:{ value:'Queued one' } }); fireEvent.click(slot.getByRole('button', { name:'Send message' }));
  await waitFor(() => expect(slot.queryByRole('button', { name:'Toggle queued messages' })).toBeNull());
});
it('shows a quoted queued reply as the quote line and the message line', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'> Quoted passage\n\nMy reply', mentions:[] }], updatedAt:1 };
  const { slot, recipients } = setup({ queuedMessages: { list: () => Promise.resolve([row]) } }); fireEvent.click(await recipients.findByRole('option'));
  const card = await slot.findByRole('region', { name:'Queued messages' });
  expect(within(card).getByText('Quoted passage')).toBeTruthy(); expect(within(card).getByText('My reply')).toBeTruthy();
});
it('renders queued messages and sends or deletes them through the SDK', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Waiting text', mentions:[] }], updatedAt:1 };
  // bb keeps this one queued (the thread cannot take it now), so the row comes back to be deleted.
  const sendNow = vi.fn(() => Promise.resolve({ ok:true, delivery:'queued' })), remove = vi.fn(() => Promise.resolve({}));
  const { slot, recipients } = setup({ queuedMessages: { list: () => Promise.resolve([row]), send:sendNow, delete:remove } }); fireEvent.click(await recipients.findByRole('option'));
  expect(await slot.findByText('Waiting text')).toBeTruthy();
  fireEvent.click(slot.getByRole('button', { name:'Send queued message 1 now' })); await waitFor(() => expect(sendNow).toHaveBeenCalledWith({ threadId:'thr_one', queuedMessageId:'q1', mode:'auto' }));
  fireEvent.click(await slot.findByRole('button', { name:'Delete queued message 1' })); await waitFor(() => expect(remove).toHaveBeenCalledWith({ threadId:'thr_one', queuedMessageId:'q1' }));
});
it('sends another thread\'s queued message without an owner bubble and keeps the working robot', async () => {
  const thread = { id:'thr_one', title:'One', projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'active', runtimeStatus:'active', queuedWork:'none', hasPendingInteraction:false, indicator:'runtime', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false }, environment:{ id:'env', path:'/x' } };
  // bb's row holds the text without the [bb message from …] header it adds on delivery.
  const row = { id:'q1', threadId:'thr_one', senderThreadId:'thr_two', content:[{ type:'text', text:'Please hold the release.', mentions:[] }], createdAt:1, updatedAt:1 };
  const sendNow = vi.fn(() => Promise.resolve({ ok:true, delivery:'steered' }));
  const { slot, recipients } = setup({ sidebarThreads: { threads:[thread], projects:[] }, queuedMessages: { list: () => Promise.resolve([row]), send:sendNow } }); fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', { name:'Send queued message 1 now' })); await waitFor(() => expect(sendNow).toHaveBeenCalled());
  await waitFor(() => expect(slot.container.querySelector('[data-queue-row="q1"]')).toBeNull());
  expect(slot.queryByRole('list', { name:'Sending' })).toBeNull();
  expect(slot.getByLabelText('The agent is working')).toBeTruthy();
});
it('drops a queued row bb already sent: deleting it answers 404 quietly and rereads the queue', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Already sent', mentions:[] }], createdAt:1, updatedAt:1 };
  let rows = [row];
  const remove = vi.fn(() => { rows = []; return Promise.reject(Object.assign(new Error('HTTP 404: Queued message not found'), { status:404 })); });
  const { slot, recipients } = setup({ queuedMessages: { list: () => Promise.resolve(rows), delete:remove } }); fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', { name:'Delete queued message 1' }));
  await waitFor(() => expect(slot.queryByText('Already sent')).toBeNull());
  expect(slot.queryByText(/Queued message not found/)).toBeNull();
});
it('rereads the queue when the chat already recorded a queued row\'s message after it was queued', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Sent meanwhile', mentions:[] }], createdAt:1, updatedAt:1 };
  let reads = 0;
  const list = vi.fn(() => Promise.resolve(++reads === 1 ? [row] : []));
  const { slot, recipients } = setup({ list: () => ({ items:[{ ...base, id:'ans_sent', question:'Sent meanwhile', questionSeq:9, createdAt:5 }], nextCursor:null }), queuedMessages: { list } }); fireEvent.click(await recipients.findByRole('option'));
  await waitFor(() => expect(list.mock.calls.length).toBeGreaterThanOrEqual(2));
  await waitFor(() => expect(slot.queryByRole('region', { name:'Queued messages' })).toBeNull());
});
it('hides a queued row as soon as the chat records its message, before the queue drops it; a repeat of the same text stays', async () => {
  const row = (id: string, createdAt: number) => ({ id, threadId:'thr_one', content:[{ type:'text', text:'Sent meanwhile', mentions:[] }], createdAt, updatedAt:createdAt });
  const { slot, recipients } = setup({ list: () => ({ items:[{ ...base, id:'ans_sent', question:'Sent meanwhile', questionSeq:9, createdAt:5 }], nextCursor:null }), queuedMessages: { list: () => Promise.resolve([row('q1', 1), row('q2', 2)]) } }); fireEvent.click(await recipients.findByRole('option'));
  await waitFor(() => expect(slot.container.querySelector('[data-queue-row="q2"]')).toBeTruthy());
  await waitFor(() => expect(slot.container.querySelector('[data-queue-row="q1"]')).toBeNull());
});
it('hides a queued row whose recorded message spells its mention or line break differently', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'@thread:thr_example#msg=7', mentions:[] }, { type:'text', text:'Why twice?', mentions:[] }], createdAt:1, updatedAt:1 };
  const { slot, recipients } = setup({ list: () => ({ items:[{ ...base, id:'ans_sent', question:'@thread:thr_example#msg=7 Why twice?', questionSeq:9, createdAt:5 }], nextCursor:null }), queuedMessages: { list: () => Promise.resolve([row, { ...row, id:'q2', content:[{ type:'text', text:'Why twice?', mentions:[] }], createdAt:2 }]) } }); fireEvent.click(await recipients.findByRole('option'));
  await waitFor(() => expect(slot.container.querySelector('[data-queue-row="q2"]')).toBeTruthy());
  await waitFor(() => expect(slot.container.querySelector('[data-queue-row="q1"]')).toBeNull());
});
it('brings a Send now row back and drops its bubble when bb keeps the message queued', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Still waiting', mentions:[] }], createdAt:1, updatedAt:1 };
  let finish!: (value: object) => void;
  const sendNow = vi.fn(() => new Promise(done => { finish = done; }));
  const { slot, recipients } = setup({ queuedMessages: { list: () => Promise.resolve([row]), send:sendNow } }); fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', { name:'Send queued message 1 now' }));
  await waitFor(() => expect(slot.container.querySelector('[data-queue-row="q1"]')).toBeNull());
  expect(slot.getAllByText('Still waiting')).toHaveLength(1);
  await act(async () => { finish({ ok:true, delivery:'queued' }); });
  await waitFor(() => expect(slot.container.querySelector('[data-queue-row="q1"]')).toBeTruthy());
  expect(slot.getAllByText('Still waiting')).toHaveLength(1);
});
it('drops a queued row bb already sent: Send now answers 404 quietly and the row does not come back', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Already sent', mentions:[] }], createdAt:1, updatedAt:1 };
  let rows = [row];
  const sendNow = vi.fn(() => { rows = []; return Promise.reject(Object.assign(new Error('HTTP 404: Queued message not found'), { status:404 })); });
  const { slot, recipients } = setup({ queuedMessages: { list: () => Promise.resolve(rows), send:sendNow } }); fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', { name:'Send queued message 1 now' }));
  await waitFor(() => expect(sendNow).toHaveBeenCalled());
  await waitFor(() => expect(slot.queryByText('Already sent')).toBeNull());
  expect(slot.queryByText(/Queued message not found/)).toBeNull();
});
it('keeps the optimistic bubble and shows no error when Send now races dispatch (409 already being sent)', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Racing message', mentions:[] }], createdAt:1, updatedAt:1 };
  let rows = [row];
  const sendNow = vi.fn(() => { rows = []; return Promise.reject(Object.assign(new Error('HTTP 409: Queued message is already being sent'), { status:409 })); });
  const { slot, recipients } = setup({ queuedMessages: { list: () => Promise.resolve(rows), send:sendNow } }); fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', { name:'Send queued message 1 now' }));
  await waitFor(() => expect(sendNow).toHaveBeenCalled());
  await waitFor(() => expect(slot.container.querySelector('[data-queue-row="q1"]')).toBeNull());
  expect(within(slot.getByRole('list', { name:'Sending' })).getByText('Racing message')).toBeTruthy();
  expect(slot.queryByRole('alert')).toBeNull();
});
it('closes edit quietly when bb is already dispatching the row during hold renewal', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Dispatching row', mentions:[] }], createdAt:1, updatedAt:1 };
  let rows = [row], holds = 0;
  const hold = vi.fn(() => ++holds === 1 ? Promise.resolve({ leaseMs:80 }) : Promise.reject(Object.assign(new Error('HTTP 409: Queued message is already being sent'), { status:409 })));
  const { slot, recipients } = setup({ queuedMessages: { list: () => Promise.resolve(rows), experimental_holdForEdit:hold, experimental_releaseEditHold: () => Promise.resolve({}) } });
  fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', { name:'Edit queued message 1' }));
  await slot.findByRole('textbox', { name:'Edit queued message' });
  rows = [];
  await waitFor(() => expect(slot.queryByRole('textbox', { name:'Edit queued message' })).toBeNull());
  expect(slot.queryByRole('alert')).toBeNull();
});
it('keeps the edited text in the composer draft and shows a neutral status when saving a queue edit races dispatch (409)', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Original queued', mentions:[] }], updatedAt:7 };
  let rows = [row];
  const release = vi.fn(() => Promise.resolve({}));
  const update = vi.fn(() => { rows = []; return Promise.reject(Object.assign(new Error('HTTP 409: Queued message is already being sent'), { status:409 })); });
  const { slot, recipients } = setup({ queuedMessages: { list: () => Promise.resolve(rows), experimental_holdForEdit: () => Promise.resolve({ leaseMs:120_000 }), experimental_releaseEditHold:release, update } });
  fireEvent.click(await recipients.findByRole('option'));
  const composer = await slot.findByRole('textbox', { name:'Send message' });
  change(composer, { target:{ value:'Existing draft' } });
  fireEvent.click(await slot.findByRole('button', { name:'Edit queued message 1' }));
  change(await slot.findByRole('textbox', { name:'Edit queued message' }), { target:{ value:'Follow-up edit' } });
  fireEvent.click(slot.getByRole('button', { name:'Confirm queued message edit' }));
  await waitFor(() => expect(slot.getByRole('status').textContent).toBe('Already sent — your edit was not applied.'));
  expect(slot.queryByRole('alert')).toBeNull();
  expect(release).toHaveBeenCalledWith({ threadId:'thr_one', queuedMessageId:'q1' });
  expect(composer.textContent).toBe('Existing draft\n\nFollow-up edit');
});
it('deletes quietly when bb is already dispatching the row (409 already being sent)', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Dispatching row', mentions:[] }], createdAt:1, updatedAt:1 };
  let rows = [row];
  const remove = vi.fn(() => { rows = []; return Promise.reject(Object.assign(new Error('HTTP 409: Queued message is already being sent'), { status:409 })); });
  const { slot, recipients } = setup({ queuedMessages: { list: () => Promise.resolve(rows), delete:remove } });
  fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', { name:'Delete queued message 1' }));
  await waitFor(() => expect(slot.queryByText('Dispatching row')).toBeNull());
  expect(slot.queryByRole('alert')).toBeNull();
});
it('keeps existing error handling for other 409 conflicts on Send now', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Still queued', mentions:[] }], createdAt:1, updatedAt:1 };
  const sendNow = vi.fn(() => Promise.reject(Object.assign(new Error('HTTP 409: Thread cannot accept message'), { status:409 })));
  const { slot, recipients } = setup({ queuedMessages: { list: () => Promise.resolve([row]), send:sendNow } }); fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', { name:'Send queued message 1 now' }));
  expect((await slot.findByRole('alert')).textContent).toContain('Thread cannot accept message');
  expect(slot.container.querySelector('[data-queue-row="q1"]')).toBeTruthy();
  expect(slot.queryByRole('list', { name:'Sending' })).toBeNull();
});
it('keeps existing error handling for other 409 conflicts on edit hold renewal', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Still queued', mentions:[] }], createdAt:1, updatedAt:1 };
  let holds = 0;
  const hold = vi.fn(() => ++holds === 1 ? Promise.resolve({ leaseMs:80 }) : Promise.reject(Object.assign(new Error('HTTP 409: Edit hold conflict'), { status:409 })));
  const { slot, recipients } = setup({ queuedMessages: { list: () => Promise.resolve([row]), experimental_holdForEdit:hold, experimental_releaseEditHold: () => Promise.resolve({}) } });
  fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', { name:'Edit queued message 1' }));
  await slot.findByRole('textbox', { name:'Edit queued message' });
  expect((await slot.findByRole('alert')).textContent).toContain('Edit hold conflict');
  expect(slot.queryByRole('textbox', { name:'Edit queued message' })).toBeNull();
});
it('says why a queued message is held, as bb does', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Held text', mentions:[] }], updatedAt:1, waitingOn:{ kind:'plugin', pluginId:'concurrency-limit', reason:'14 of 14 running on host Mac' } };
  const { slot, recipients } = setup({ queuedMessages: { list: () => Promise.resolve([row]) }, plugins: { list: async () => ({ plugins:[{ id:'concurrency-limit', name:'Concurrency limit', icon:'Gauge' }] }) } }); fireEvent.click(await recipients.findByRole('option'));
  expect(await slot.findByText('Held by Concurrency limit · 14 of 14 running on host Mac')).toBeTruthy();
});
it('labels no queued message the owner wrote through Agent Hub, while CLI and other plugins keep their source', async () => {
  const row = (id: string, at: number, text: string, from: Record<string, string>) => ({ id, threadId:'thr_one', ...from, content:[{ type:'text', text, mentions:[] }], updatedAt:at });
  // answers is Agent Hub's former plugin id. The plugin list matches the earlier test's, since brands are listed once per page load.
  const rows = [row('q1', 1, 'Typed by the owner', { origin:'plugin', originPluginId:'agent-hub' }), row('q2', 2, 'Typed before the rename', { origin:'plugin', originPluginId:'answers' }), row('q3', 3, 'Typed in a terminal', { origin:'cli' }), row('q4', 4, 'A held update', { origin:'plugin', originPluginId:'concurrency-limit' })];
  const { slot, recipients } = setup({ queuedMessages: { list: () => Promise.resolve(rows) }, plugins: { list: async () => ({ plugins:[{ id:'agent-hub', name:'Agent Hub', icon:'MessageQuestion' }, { id:'concurrency-limit', name:'Concurrency limit', icon:'Gauge' }] }) } }); fireEvent.click(await recipients.findByRole('option'));
  const queued = (id: string) => slot.container.querySelector(`[data-queue-row="${id}"]`)!;
  await waitFor(() => expect(queued('q3')?.textContent).toMatch(/From\s*CLI/));
  for (const id of ['q1', 'q2']) { expect(queued(id).textContent).toMatch(/^Typed/); expect(queued(id).textContent).not.toMatch(/From/); expect(within(queued(id) as HTMLElement).queryByRole('img', { name:/^From / })).toBeNull(); }
  expect(await within(queued('q4') as HTMLElement).findByRole('img', { name:'From Concurrency limit' })).toBeTruthy();
});
it('brands sweep script rows while preserving other tags and plugin and owner rows', async () => {
  const script = { threadId: 'thr_one', origin: null, originPluginId: null, senderThreadId: null, initiator: 'user',
    payload: { kind: 'inline' }, updatedAt: 1 };
  const rows = [
    { ...script, id: 'sweep', content: [{ type: 'text', text: '[sweep] Clean up the test queue', mentions: [] }] },
    { ...script, id: 'refresh', content: [{ type: 'text', text: '[refresh] Poll the test queue', mentions: [] }] },
    { ...script, id: 'owner', origin: 'app', content: [{ type: 'text', text: '[sweep] Typed by the owner', mentions: [] }] },
    { ...script, id: 'plugin', origin: 'plugin', originPluginId: 'concurrency-limit',
      content: [{ type: 'text', text: '[sweep] Plugin message', mentions: [] }] },
  ];
  const { slot, recipients } = setup({ queuedMessages: { list: async () => rows },
    plugins: { list: async () => ({ plugins: [{ id: 'concurrency-limit', name: 'Concurrency limit', icon: 'Gauge' }] }) } });
  fireEvent.click(await recipients.findByRole('option'));
  const sweep = await slot.findByRole('img', { name: 'Sweep script' });
  expect(sweep.closest('[data-queue-row]')?.getAttribute('data-queue-row')).toBe('sweep');
  expect(sweep.closest('[data-queue-row]')?.textContent).toContain('[sweep] Clean up the test queue');
  expect(slot.getAllByRole('img', { name: 'Sweep script' })).toHaveLength(1);
  const plugin = await slot.findByRole('img', { name: 'From Concurrency limit' });
  expect(plugin.closest('[data-queue-row]')?.getAttribute('data-queue-row')).toBe('plugin');
});
it('shows a plugin\'s queued message with the plugin icon instead of bb\'s header and the From line', async () => {
  const row = { id:'q1', threadId:'thr_one', originPluginId:'concurrency-limit', content:[{ type:'text', text:'[bb message from plugin:concurrency-limit]\n\n`Needs attention` · 2 to review', mentions:[] }], updatedAt:1 };
  const { slot, recipients } = setup({ queuedMessages: { list: () => Promise.resolve([row]) }, plugins: { list: async () => ({ plugins:[{ id:'concurrency-limit', name:'Concurrency limit', icon:'Gauge' }] }) } }); fireEvent.click(await recipients.findByRole('option'));
  expect(await slot.findByRole('img', { name:'From Concurrency limit' })).toBeTruthy();
  const preview = slot.container.querySelector('[data-queue-row="q1"]')!;
  expect(preview.textContent).not.toContain('[bb message from');
  expect(preview.textContent).toContain('Needs attention');
  expect(preview.textContent).not.toMatch(/From\s*Concurrency limit/);
});
it('slides a queue card in once: coming back to its chat draws it in place, a new one after it left slides again', async () => {
  const first = { ...one, threadId:'thr_slide' }, two = { ...one, threadId:'thr_two', threadTitle:'Two' };
  let rows: Record<string, any[]> = { thr_slide:[{ id:'q1', threadId:'thr_slide', content:[{ type:'text', text:'Queued one', mentions:[] }], updatedAt:1 }], thr_two:[] };
  const { slot, recipients } = setup({ recipients:[first, two], queuedMessages: { list: ({ threadId }: any) => Promise.resolve(rows[threadId]), delete: async () => { rows = { ...rows, thr_slide:[] }; return {}; } } });
  const card = () => slot.getByRole('button', { name:'Toggle queued messages' }).closest('.grid') as HTMLElement;
  fireEvent.click((await recipients.findAllByRole('option'))[0]!);
  await slot.findByRole('button', { name:'Toggle queued messages' }); expect(card().className).toContain('starting:');
  fireEvent.click(recipients.getAllByRole('option')[1]!); await waitFor(() => expect(slot.queryByRole('button', { name:'Toggle queued messages' })).toBeNull());
  fireEvent.click(recipients.getAllByRole('option')[0]!);
  await slot.findByRole('button', { name:'Toggle queued messages' }); expect(card().className).not.toContain('starting:');
  // The queue empties, the card slides away; a message queued after that slides in again.
  fireEvent.click(slot.getByRole('button', { name:/^Delete/ }));
  await waitFor(() => expect(slot.queryByRole('button', { name:'Toggle queued messages' })).toBeNull(), { timeout:1000 });
  rows = { ...rows, thr_slide:[{ id:'q2', threadId:'thr_slide', content:[{ type:'text', text:'Queued one', mentions:[] }], updatedAt:2 }] };
  fireEvent.click(recipients.getAllByRole('option')[1]!); fireEvent.click(recipients.getAllByRole('option')[0]!);
  await slot.findByRole('button', { name:'Toggle queued messages' }); expect(card().className).toContain('starting:');
});
it('offers bb\'s Scroll to latest button once the last message is out of sight below, and scrolls there', async () => {
  const { slot, recipients } = setup(); fireEvent.click(await recipients.findByRole('option'));
  await slot.findByRole('list', { name:'History' }); const button = document.querySelector('[aria-label="Scroll to latest"]') as HTMLElement;
  expect(button.className).toContain('invisible');
  const view = slot.getByRole('list', { name:'History' }).closest('.overflow-auto') as HTMLElement, last = slot.getByRole('list', { name:'History' }).lastElementChild as HTMLElement;
  Object.defineProperty(view, 'clientHeight', { configurable:true, value:500 }); // a shown chat (a hidden one, 0 high, is left alone)
  Object.defineProperty(view, 'scrollHeight', { configurable:true, value:1500 }); let top = 1000; Object.defineProperty(view, 'scrollTop', { configurable:true, get:() => top, set:v => { top = v; } });
  view.getBoundingClientRect = () => ({ top:0, bottom:500 }) as DOMRect; last.getBoundingClientRect = () => ({ top:900, bottom:1000 }) as DOMRect;
  const scrollTo = vi.fn(); view.scrollTo = scrollTo as any;
  // At the very end the button stays hidden even if the last row still measures below the stack (a stack settling).
  fireEvent.scroll(view); await new Promise(r => setTimeout(r, 50)); expect(button.className).toContain('invisible');
  top = 0; fireEvent.scroll(view);
  await waitFor(() => expect(button.className).not.toContain('invisible'));
  fireEvent.click(button); expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior:'smooth' }));
  last.getBoundingClientRect = () => ({ top:300, bottom:450 }) as DOMRect; fireEvent.scroll(view);
  await waitFor(() => expect(button.className).toContain('invisible'));
});
it('moves a queued message sent now straight from the queue into the chat', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Steer me', mentions:[] }], updatedAt:1, sendAt:Date.now() + 3600000, state:'scheduled' };
  let rows = [row], finish = (_: unknown) => {};
  const sendNow = vi.fn(() => { rows = []; return new Promise(resolve => { finish = resolve; }); });
  const { slot, recipients } = setup({ queuedMessages: { list: () => Promise.resolve(rows), send:sendNow } }); fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('Steer me');
  fireEvent.click(slot.getByRole('button', { name:'Send queued message 1 now' }));
  // Before bb even answers, the row is gone from the queue and the message stands in the chat.
  await waitFor(() => expect(slot.queryByRole('region', { name:'Queued messages' })?.textContent ?? '').not.toContain('Steer me'));
  expect(slot.getByText('Steer me')).toBeTruthy();
  finish({ ok:true, delivery:'sent' });
  await waitFor(() => expect(sendNow).toHaveBeenCalled());
});
it('keeps a delivered queued message in the queue card until the chat records it', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Waiting text', mentions:[] }], updatedAt:1 };
  let rows = [row], emptied = 0;
  const sendNow = vi.fn(() => { rows = []; return Promise.resolve({}); });
  const list = () => { if (!rows.length) emptied++; return Promise.resolve(rows); };
  const { slot, recipients } = setup({ queuedMessages: { list, send:sendNow } }); fireEvent.click(await recipients.findByRole('option'));
  expect(await slot.findByText('Waiting text')).toBeTruthy();
  fireEvent.click(slot.getByRole('button', { name:'Send queued message 1 now' })); await waitFor(() => expect(emptied).toBeGreaterThan(0));
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(slot.getByText('Waiting text')).toBeTruthy();
});
it('drops a delivered bb notice from the queue card at once, as the chat never records it as a message', async () => {
  let rows: unknown[] = [{ id:'q1', threadId:'thr_one', content:[{ type:'text', text:'[bb system] raw report', mentions:[] }], systemNotice:{ kind:'child-completed', subject:{ kind:'thread', threadId:'child0', threadName:'Child 0' } }, updatedAt:1 }];
  const sendNow = vi.fn(() => { rows = []; return Promise.resolve({}); });
  const { slot, recipients } = setup({ queuedMessages: { list: () => Promise.resolve(rows), send:sendNow } }); fireEvent.click(await recipients.findByRole('option'));
  await waitFor(() => expect(slot.container.querySelector('[data-queued-message-system-notice]')).toBeTruthy());
  fireEvent.click(slot.getByRole('button', { name:'Send queued message 1 now' }));
  await waitFor(() => expect(slot.container.querySelector('[data-queued-message-system-notice]')).toBeNull());
});
it('shows bb system notice icon and text for completed and failed children', async () => {
  const rows = (['child-completed', 'child-failed'] as const).map((kind, n) => ({ id:`q${n}`, threadId:'thr_one', content:[{ type:'text', text:'[bb system] raw report', mentions:[] }], systemNotice:{ kind, subject:{ kind:'thread', threadId:`child${n}`, threadName:`Child ${n}` } }, updatedAt:1 }));
  const { slot, recipients } = setup({ queuedMessages:{ list: () => Promise.resolve(rows) } }); fireEvent.click(await recipients.findByRole('option'));
  const notices = await waitFor(() => { const nodes = slot.container.querySelectorAll('[data-queued-message-system-notice]'); expect(nodes).toHaveLength(2); return nodes; });
  expect(Array.from(notices).map(node => [node.getAttribute('title'), node.querySelector('[data-icon]')?.getAttribute('data-icon')])).toEqual([['Child 0 finished', 'CircleCheck'], ['Child 1 failed', 'CircleX']]);
  expect(notices[0]?.classList.contains('text-destructive')).toBe(false);
  expect(notices[1]?.classList.contains('text-destructive')).toBe(true);
  expect(slot.queryByText('[bb system] raw report')).toBeNull();
});
it('shows the thread\'s pending bb form in the bottom stack, keeping the composer and footer', async () => {
  const thread = { id:'thr_one', title:'One', projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'active', runtimeStatus:'active', queuedWork:'none', hasPendingInteraction:true, indicator:'none', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false }, environment:{ id:'env', path:'/x', branchName:'main' } };
  const question = { id:'i1', threadId:'thr_one', status:'pending', payload:{ kind:'user_question', questions:[{ id:'q1', prompt:'Choose?', shortLabel:'Choice', required:true, multiSelect:false, allowFreeText:false, options:[{ value:'a', label:'Alpha' }] }] } };
  const list = vi.fn(() => Promise.resolve([question]));
  const { slot, recipients } = setup({ sidebarThreads:{ threads:[thread], projects:[] }, interactions:{ list } }); fireEvent.click(await recipients.findByRole('option'));
  const composer = (await slot.findByRole('textbox', { name:'Send message' })).closest('form')!;
  expect(composer.parentElement?.hidden).toBe(false);
  expect(slot.getByText('main')).toBeTruthy();
  await waitFor(() => expect(slot.container.querySelector('[data-pending-question-card]')?.closest('[data-promptbox-shell]')).toBeTruthy());
  expect(slot.getByRole('button', { name:/Alpha/ })).toBeTruthy();
  expect(list).toHaveBeenCalledWith({ threadId:'thr_one' });
});
it('answers an open agent question of the conversation from the bottom stack, outside the history', async () => {
  const open = { ...base, id:'ans_open', kind:'for_me' as const, status:'open' as const, question:'Ship it?', answer:null, answerSeq:null, options:['Yes', 'No'], recommended:'Yes' };
  const reply = vi.fn(() => ({ ok:true, delivery:'sent' }));
  const { slot, recipients, list } = setup({ list: (input: any) => ({ items: input.view === 'for_me' ? [open] : [base], nextCursor:null }), rpc: { reply } });
  fireEvent.click(await recipients.findByRole('option'));
  const card = await slot.findByRole('region', { name:'Questions for you' });
  expect(card.closest('[data-promptbox-shell]')?.closest('[data-composer-stack]')).toBeTruthy();
  expect(within(card).getByText('Question for you')).toBeTruthy();
  expect(within(slot.getByRole('list', { name:'History' })).queryByText('Ship it?')).toBeNull();
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ view:'for_me', threadId:'thr_one' }));
  fireEvent.click(within(card).getByRole('button', { name:/^Yes/ }));
  await waitFor(() => expect(reply).toHaveBeenCalledWith(expect.objectContaining({ id:'ans_open', text:'Yes' })));
  expect(slot.getByRole('textbox', { name:'Send message' })).toBeTruthy();
});
it('takes an answered question out of the stack and the history while the reply is sent; a failed one comes back', async () => {
  const open = { ...base, id:'ans_open', kind:'for_me' as const, status:'open' as const, question:'Ship it?', answer:null, answerSeq:null, options:['Yes', 'No'] };
  let reject!: (error: Error) => void;
  const reply = vi.fn(() => new Promise((_, no) => { reject = no; }));
  const { slot, recipients } = setup({ list: (input: any) => ({ items: input.view === 'for_me' ? [open] : [base, open], nextCursor:null }), rpc: { reply } });
  fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(within(await slot.findByRole('region', { name:'Questions for you' })).getByRole('button', { name:/^Yes/ }));
  expect(slot.queryByRole('region', { name:'Questions for you' })).toBeNull();
  expect(within(slot.getByRole('list', { name:'History' })).queryByText('Ship it?')).toBeNull();
  await act(async () => { reject(new Error('Offline')); });
  const card = await slot.findByRole('region', { name:'Questions for you' });
  expect(within(card).getByRole('alert').textContent).toContain('Offline');
  expect(within(slot.getByRole('list', { name:'History' })).queryByText('Ship it?')).toBeNull();
});
describe('an answer waiting in the queue', () => {
  const open = { ...base, id:'ans_open', kind:'for_me' as const, status:'open' as const, question:'Ship it?', answer:null, answerSeq:null, options:['Yes', 'No'], createdAt:10, updatedAt:10 };
  const waiting = { ...open, status:'replied' as const, answer:'Yes', answerSource:'user' as const, answeredAt:20, updatedAt:20, ownerAnswerQueueId:'q_answer' };
  const delivered = { ...waiting, ownerAnswerQueueId:null, answeredAt:30, updatedAt:30 };
  const row = { id:'q_answer', threadId:'thr_one', content:[{ type:'text', text:'> Ship it?\n\nYes', mentions:[] }], model:'opus', reasoningLevel:'high', serviceTier:'default', permissionMode:'auto', createdAt:21, updatedAt:21 };
  const history = (slot: any) => within(slot.getByRole('list', { name:'History' }));
  it('keeps the question out of the history and the stack until bb delivers it, then shows it in the history', async () => {
    let item: any = waiting, rows: any[] = [row];
    const { slot, recipients } = setup({ list: (input: any) => ({ items: input.view === 'for_me' ? (item.status === 'open' ? [item] : []) : [base, item], nextCursor:null }), queuedMessages: { list: async () => rows } });
    fireEvent.click(await recipients.findByRole('option'));
    const queue = await slot.findByRole('region', { name:'Queued messages' });
    expect(within(queue).getByText(/Yes/)).toBeTruthy();
    expect(history(slot).queryByText('Ship it?')).toBeNull();
    expect(slot.queryByRole('region', { name:'Questions for you' })).toBeNull();
    item = delivered; rows = [];
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items', 'answers:queue']); });
    expect(await history(slot).findByText('Ship it?')).toBeTruthy();
  });
  it('stays hidden after a reload whichever of the page and the queue arrives first, and when the queue cannot be read', async () => {
    for (const queue of [async () => [row], async () => { await new Promise(resolve => setTimeout(resolve, 50)); return [row]; }, async () => []]) {
      const { slot, recipients } = setup({ list: (input: any) => ({ items: input.view === 'for_me' ? [] : [base, waiting], nextCursor:null }), queuedMessages: { list: queue } });
      fireEvent.click(await recipients.findByRole('option'));
      await slot.findByRole('list', { name:'History' });
      await new Promise(resolve => setTimeout(resolve, 80));
      expect(history(slot).queryByText('Ship it?')).toBeNull();
      cleanup();
    }
  });
  it('brings the question back to the stack when the answer is removed from the queue, and it can be answered again', async () => {
    const reopened = { ...open, updatedAt:40 };
    let item: any = open, stamp = 0;
    const reply = vi.fn(() => { item = waiting; stamp++; return { delivery:'queued' }; });
    const { slot, recipients } = setup({ list: (input: any) => ({ items: input.view === 'for_me' ? (item.status === 'open' ? [item] : []) : [base, item], nextCursor:null }), queuedMessages: { list: async () => item === waiting ? [row] : [] }, rpc: { reply, queueStamp: () => ({ stamp }) } });
    fireEvent.click(await recipients.findByRole('option'));
    fireEvent.click(within(await slot.findByRole('region', { name:'Questions for you' })).getByRole('button', { name:/^Yes/ }));
    await waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items', 'answers:queue']); });
    await slot.findByRole('region', { name:'Queued messages' });
    expect(slot.queryByRole('region', { name:'Questions for you' })).toBeNull();
    expect(history(slot).queryByText('Ship it?')).toBeNull();
    item = reopened; stamp++;
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items', 'answers:queue']); });
    const card = await slot.findByRole('region', { name:'Questions for you' });
    expect(history(slot).queryByText('Ship it?')).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name:/^Yes/ }));
    await waitFor(() => expect(reply).toHaveBeenCalledTimes(2));
  });
  it('keeps the question hidden while its queue row sits there with a send failure', async () => {
    const failed = { ...row, failureReason:'Provider offline', state:'failed' };
    const { slot, recipients } = setup({ list: (input: any) => ({ items: input.view === 'for_me' ? [] : [base, waiting], nextCursor:null }), queuedMessages: { list: async () => [failed] } });
    fireEvent.click(await recipients.findByRole('option'));
    await slot.findByRole('region', { name:'Queued messages' });
    expect(history(slot).queryByText('Ship it?')).toBeNull();
  });
  it('shows a delivered question in the history even when its answer message was never ingested', async () => {
    const { slot, recipients } = setup({ list: (input: any) => ({ items: input.view === 'for_me' ? [] : [base, delivered], nextCursor:null }) });
    fireEvent.click(await recipients.findByRole('option'));
    expect(await history(slot).findByText('Ship it?')).toBeTruthy();
  });
  it('offers no search result for the question until its answer is delivered, then jumps to it', async () => {
    let item: any = waiting, rows: any[] = [row];
    const { slot, recipients, list } = setup({ list: (input: any) => input.query ? { items:[item].filter(found => !found.ownerAnswerQueueId), nextCursor:null } : input.anchor ? { items:[item], nextCursor:null, newerCursor:'1|ans_open' } : { items: input.view === 'for_me' ? [] : [base, item], nextCursor:null }, queuedMessages: { list: async () => rows } });
    fireEvent.click(await recipients.findByRole('option'));
    await slot.findByRole('region', { name:'Queued messages' });
    fireEvent.click(slot.getByRole('button', { name:'Search conversation' }));
    const box = slot.getByRole('textbox', { name:'Search conversation' });
    change(box, { target:{ value:'Ship' } });
    await waitFor(() => expect(list).toHaveBeenCalledWith(expect.objectContaining({ query:'Ship' })));
    const results = await slot.findByRole('listbox', { name:'Search results' });
    await act(async () => { await new Promise(done => setTimeout(done, 0)); });
    expect(within(results).queryByRole('option')).toBeNull(); // the card is not in the history, so there is nothing to jump to
    item = delivered; rows = [];
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items', 'answers:queue']); });
    // The query stays as typed: the open search follows the delivery by itself.
    fireEvent.click(await within(results).findByRole('option', { name:/Yes/ }));
    await waitFor(() => expect(document.querySelector('[data-history-ids~="ans_open"]')?.hasAttribute('data-flash')).toBe(true));
  });
  it('shows the question once the server drops its link, though the page that holds it is unchanged', async () => {
    let linked = true;
    const { slot, recipients } = setup({ list: (input: any) => ({ items: input.view === 'for_me' ? [] : [base, waiting], nextCursor:null }), rpc: { queueRowLinks: () => ({ linked: linked ? ['q_answer'] : [], replying:false }) }, queuedMessages: { list: async () => [row] } });
    fireEvent.click(await recipients.findByRole('option'));
    await slot.findByRole('region', { name:'Queued messages' });
    expect(history(slot).queryByText('Ship it?')).toBeNull();
    linked = false;
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items']); });
    expect(await history(slot).findByText('Ship it?')).toBeTruthy();
  });
  it('checks every question beyond the first 500 awaiting ones, so a linked one stays hidden and shows once its link clears', async () => {
    // 501 awaiting questions: the last one by id falls past the 500-id cap of one check, with its queue id as well.
    const filler = Array.from({ length: 500 }, (_, index) => ({ ...waiting, id:`ans_a${String(index).padStart(3, '0')}`, question:`Filler ${index}`, ownerAnswerQueueId:`q_a${String(index).padStart(3, '0')}` }));
    const last = { ...waiting, id:'ans_zlast', ownerAnswerQueueId:'q_zlast' };
    let linked = true;
    const requested: string[][] = [];
    const { slot, recipients } = setup({
      list: (input: any) => ({ items: input.view === 'for_me' ? [] : [base, ...filler, last], nextCursor:null }),
      // Like the server: only the requested ids come back, over the cap the request would be refused.
      rpc: { queueRowLinks: (input: any) => {
        if (input.ids.length > 500 || input.itemIds.length > 500) throw new Error('over the cap');
        requested.push(input.itemIds);
        return { linked: input.ids.filter((id: string) => id !== 'q_zlast' || linked), replying:false, items: input.itemIds.map((id: string) => id === 'ans_zlast' ? { id, status:'replied', answeredAt: linked ? 20 : 30, ownerAnswerQueueId: linked ? 'q_zlast' : null } : { id, status:'replied', answeredAt:20, ownerAnswerQueueId:`q_${id.slice(4)}` }) };
      } },
      queuedMessages: { list: async () => [row] } });
    fireEvent.click(await recipients.findByRole('option'));
    await slot.findByText('Question one');
    await waitFor(() => expect(requested.flat()).toContain('ans_zlast'));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(history(slot).queryByText('Ship it?')).toBeNull();
    linked = false;
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items']); });
    expect(await history(slot).findByText('Ship it?')).toBeTruthy();
  });
  describe('an older page that stays as it was read', () => {
    // Load earlier freezes the page holding the question; the server's own word on the question decides what the chat shows.
    const progress = { ...base, id:'ans_progress', kind:'update' as const, question:'Progress', answer:'Progress', createdAt:25, answeredAt:25, updatedAt:25 };
    const older = async (real: () => any) => {
      const { slot, recipients } = setup({
        list: (input: any) => input.view === 'for_me' ? { items: real().status === 'open' ? [real()] : [], nextCursor:null } : input.cursor ? { items:[waiting], nextCursor:null } : { items:[base, progress], nextCursor:'25|ans_progress' },
        rpc: { queueRowLinks: () => ({ linked: real().ownerAnswerQueueId ? [real().ownerAnswerQueueId] : [], replying:false, items:[{ id:'ans_open', status:real().status, answeredAt:real().answeredAt ?? null, ownerAnswerQueueId:real().ownerAnswerQueueId ?? null }] }) },
        queuedMessages: { list: async () => real().ownerAnswerQueueId ? [row] : [] } });
      fireEvent.click(await recipients.findByRole('option'));
      await slot.findByRole('region', { name:'Queued messages' });
      fireEvent.click(await slot.findByRole('button', { name:'Load earlier' }));
      await waitFor(() => expect(slot.queryByRole('button', { name:'Load earlier' })).toBeNull());
      return slot;
    };
    it('leaves a question the owner got back out of the history, and shows it in the stack, whatever the page still holds', async () => {
      let real: any = waiting;
      const slot = await older(() => real);
      expect(history(slot).queryByText('Ship it?')).toBeNull();
      real = { ...open, updatedAt:40 };
      await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items', 'answers:queue']); });
      expect(await slot.findByRole('region', { name:'Questions for you' })).toBeTruthy();
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(history(slot).queryByText('Ship it?')).toBeNull();
    });
    it('places a delivered question at its real delivery time, whatever the page still holds', async () => {
      let real: any = waiting;
      const slot = await older(() => real);
      expect(history(slot).queryByText('Ship it?')).toBeNull();
      real = delivered; // delivered at 30, after the progress message at 25; the page still says it was answered at 20
      await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items', 'answers:queue']); });
      const question = await history(slot).findByText('Ship it?'), between = history(slot).getByText('Progress');
      expect(between.compareDocumentPosition(question) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });
    it('keeps a re-answered question out of the history while the new answer waits, and shows it once that one is delivered', async () => {
      let real: any = waiting;
      const requested: string[][] = [];
      const { slot, recipients } = setup({
        list: (input: any) => input.view === 'for_me' ? { items: real.status === 'open' ? [real] : [], nextCursor:null } : input.cursor ? { items:[waiting], nextCursor:null } : { items:[base, progress], nextCursor:'25|ans_progress' },
        // Like the server: only the requested links come back, and the item's live state with its live link.
        rpc: { queueRowLinks: (input: any) => { requested.push(input.ids); return { linked: input.ids.filter((id: string) => id === real.ownerAnswerQueueId), replying:false, items:[{ id:'ans_open', status:real.status, answeredAt:real.answeredAt ?? null, ownerAnswerQueueId:real.ownerAnswerQueueId ?? null }] }; } },
        queuedMessages: { list: async () => real.ownerAnswerQueueId ? [row] : [] } });
      fireEvent.click(await recipients.findByRole('option'));
      await slot.findByRole('region', { name:'Queued messages' });
      fireEvent.click(await slot.findByRole('button', { name:'Load earlier' }));
      await waitFor(() => expect(slot.queryByRole('button', { name:'Load earlier' })).toBeNull());
      const refresh = () => act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items', 'answers:queue']); });
      expect(history(slot).queryByText('Ship it?')).toBeNull();
      real = { ...open, updatedAt:40 }; // the first answer is cancelled
      await refresh();
      await slot.findByRole('region', { name:'Questions for you' });
      real = { ...waiting, ownerAnswerQueueId:'q_second', updatedAt:50 }; // answered again, the thread is still busy
      await refresh();
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(requested.every(ids => !ids.includes('q_second'))).toBe(true); // the frozen snapshot only knows the first link
      expect(history(slot).queryByText('Ship it?')).toBeNull();
      real = delivered;
      await refresh();
      expect(await history(slot).findByText('Ship it?')).toBeTruthy();
    });
  });
  describe('live updates around the delivery of an edited answer', () => {
    const edited = { ...row, content:[{ type:'text', text:'> Ship it?\n\nYes edited', mentions:[] }] };
    const answerMessage = { ...base, id:'ans_mine', kind:'mine' as const, status:'answered' as const, question:'> Ship it?\n\nYes edited', questionSeq:5, answer:'Done', answerSeq:6, turnId:'turn_x', createdAt:35, updatedAt:35 };
    // The server settles the question and ingest adds the delivered message in either order; the question is out of the history
    // exactly until the server says its answer was delivered, whichever of the two updates lands first.
    const flow = async (order: 'question first' | 'message first', how: 'wait' | 'send now') => {
      let item: any = waiting, rows: any[] = [edited], message: Item | null = null;
      const sendNow = vi.fn(async () => ({ ok:true, delivery:'queued' }));
      const { slot, recipients } = setup({ list: (input: any) => ({ items: input.view === 'for_me' ? [] : [base, item, ...(message ? [message] : [])], nextCursor:null }), queuedMessages: { list: async () => rows, send:sendNow } });
      fireEvent.click(await recipients.findByRole('option'));
      const queue = await slot.findByRole('region', { name:'Queued messages' });
      expect(within(queue).getByText(/Yes edited/)).toBeTruthy();
      expect(history(slot).queryByText('Ship it?')).toBeNull();
      if (how === 'send now') {
        fireEvent.click(within(queue).getByRole('button', { name:'Send queued message 1 now' }));
        await waitFor(() => expect(sendNow).toHaveBeenCalledWith({ threadId:'thr_one', queuedMessageId:'q_answer', mode:'auto' }));
        expect(history(slot).queryByText('Ship it?')).toBeNull(); // the row is on its way, the server has not said it arrived
      }
      const refresh = () => act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items', 'answers:queue']); });
      rows = [];
      if (order === 'question first') {
        item = delivered; await refresh();
        expect(await history(slot).findByText('Ship it?')).toBeTruthy(); // visible before the answer message is ingested
        expect(history(slot).queryByText(/Yes edited/)).toBeNull();
        message = answerMessage; await refresh();
      } else {
        message = answerMessage; await refresh();
        expect(await history(slot).findByText(/Yes edited/)).toBeTruthy();
        // Still waiting for the server's word: the only "Ship it?" is the quote inside the answer message, not a question of its own.
        const quoted = history(slot).getAllByText(/Ship it\?/);
        expect(quoted).toHaveLength(1); expect(quoted[0]!.textContent).toContain('Yes edited');
        item = delivered; await refresh();
      }
      // The question is its own entry once delivered, so the answer message no longer quotes it.
      await waitFor(() => { const [only] = history(slot).getAllByText('Ship it?'); expect(history(slot).getAllByText('Ship it?')).toHaveLength(1); expect(only!.closest('li')?.textContent ?? 'Yes edited').not.toContain('Yes edited'); });
      const question = history(slot).getByText('Ship it?'), text = await history(slot).findByText(/Yes edited/);
      expect(history(slot).queryByText('Yes')).toBeNull(); // the original answer text never shows, only the edited message
      expect(question.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    };
    it.each(['question first', 'message first'] as const)('shows the question with the delivered edited text when the %s update lands first', order => flow(order, 'wait'));
    it.each(['question first', 'message first'] as const)('does the same after Send now, when the %s update lands first', order => flow(order, 'send now'));
  });
  describe('where the delivered question sits', () => {
    const mine = (createdAt: number) => ({ ...base, id:'ans_mine', kind:'mine' as const, status:'answered' as const, question:'> Ship it?\n\nYes', questionSeq:5, answer:'Done', answerSeq:6, turnId:'turn_x', createdAt, updatedAt:createdAt });
    const placed = (question: Item, answer: Item, others: Item[] = []) => conversation([question, ...others, answer].sort((a, b) => (a.answeredAt ?? a.createdAt) - (b.answeredAt ?? b.createdAt)).map(item => [item]), false).entries.map(entry => entry.group[0]!.id);
    it('puts the question right above its answer whether bb reported the delivery before or after the request event', () => {
      expect(placed({ ...delivered, answeredAt:100 }, mine(150))).toEqual(['ans_open', 'ans_mine']);
      expect(placed({ ...delivered, answeredAt:200 }, mine(150))).toEqual(['ans_open', 'ans_mine']);
    });
    it('puts a message that arrived before the delivery ahead of the question, and the question alone when the answer never arrives', () => {
      const between = { ...base, id:'ans_between', kind:'update' as const, question:'Progress', answer:'Progress', createdAt:50, answeredAt:50 };
      expect(placed({ ...delivered, answeredAt:100 }, mine(150), [between])).toEqual(['ans_between', 'ans_open', 'ans_mine']);
      expect(conversation([[between], [{ ...delivered, answeredAt:100 }]], false).entries.map(entry => entry.group[0]!.id)).toEqual(['ans_between', 'ans_open']);
    });
    it('keeps an ordinary reply in its place, and lets a question recorded later stay with it', () => {
      const between = { ...base, id:'ans_between', kind:'update' as const, question:'Progress', answer:'Progress', createdAt:150, answeredAt:150 };
      // The reply was ingested at 100, an independent message came at 150, the question was recorded at 200.
      expect(placed({ ...delivered, answeredAt:200 }, mine(100), [between])).toEqual(['ans_open', 'ans_mine', 'ans_between']);
    });
    it('stands the pair at the request event, whatever came between the request and the delivery', () => {
      // A window of milliseconds in practice (bb creates the request when it dispatches the row), so this order is accepted as is.
      const between = { ...base, id:'ans_between', kind:'update' as const, question:'Progress', answer:'Progress', createdAt:175, answeredAt:175 };
      expect(placed({ ...delivered, answeredAt:200 }, mine(150), [between])).toEqual(['ans_open', 'ans_mine', 'ans_between']);
    });
    it('shows every question answered by one pooled row', () => {
      const second = { ...delivered, id:'ans_second', question:'Ship it too?', answeredAt:100 };
      expect(conversation([[{ ...delivered, answeredAt:100 }], [second]], false).entries.map(entry => entry.group[0]!.id)).toEqual(['ans_open', 'ans_second']);
    });
  });
});
it('starts reading a contact\'s first page when the pointer goes down on it, with the input the chat then reads', async () => {
  const two = { ...one, threadId:'thr_two', threadTitle:'Two', preview:'Second preview' };
  const { recipients, list } = setup({ recipients:[one, two] });
  const row = (await recipients.findAllByRole('option'))[1]!;
  fireEvent.pointerDown(row);
  await waitFor(() => expect(list).toHaveBeenCalledWith(expect.objectContaining({ view:'all', threadId:'thr_two', order:'activity', limit:20 })));
  // The test host's reads are never fresh; bb's stay fresh for 2 s, so there the click reuses this read.
});
it('marks a contact whose thread waits for input', async () => {
  const idle = { projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'idle', runtimeStatus:'idle', queuedWork:'none', hasPendingInteraction:true, indicator:'none', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false }, environment:{ id:'env', path:'/x' } };
  const two = { ...one, threadId:'thr_two', threadTitle:'Two' };
  const { recipients } = setup({ recipients:[one, two], sidebarThreads:{ threads:[{ ...idle, id:'thr_one', title:'One' }, { ...idle, id:'thr_two', title:'Two', hasPendingInteraction:false }], projects:[] }, interactions:{ list: () => Promise.resolve([]) } });
  const [first, second] = await recipients.findAllByRole('option');
  expect(within(first!).getByLabelText('Needs input').getAttribute('data-icon')).toBe('CircleQuestion');
  expect(within(second!).queryByLabelText('Needs input')).toBeNull();
});
it('renews the edit hold lease while the queued message is being edited', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Waiting text', mentions:[] }], updatedAt:7 };
  const hold = vi.fn(() => Promise.resolve({ leaseMs:200 }));
  const { slot, recipients } = setup({ queuedMessages: { list: () => Promise.resolve([row]), experimental_holdForEdit:hold, experimental_releaseEditHold: () => Promise.resolve({}) } }); fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', { name:'Edit queued message 1' }));
  await slot.findByRole('textbox', { name:'Edit queued message' });
  await waitFor(() => expect(hold.mock.calls.length).toBeGreaterThanOrEqual(3));
});
it('edits queued text and attachments through the composer, holding it while edited', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Waiting text', mentions:[] }, { type:'localFile', path:'/old', name:'old.txt' }], model:'opus', reasoningLevel:'high', serviceTier:'default', permissionMode:'auto', updatedAt:7 };
  const hold = vi.fn(() => Promise.resolve({})), update = vi.fn(() => Promise.resolve({})), release = vi.fn(() => Promise.resolve({}));
  const { slot, recipients } = setup({ sidebarThreads: { threads:[{ id:'thr_one', title:'One', projectId:'pr_one', providerId:'provider_example', status:'idle', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false } }], projects:[] }, queuedMessages: { list: () => Promise.resolve([row]), experimental_holdForEdit:hold, update, experimental_releaseEditHold:release } }); fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', { name:'Edit queued message 1' }));
  const editor = await slot.findByRole('textbox', { name:'Edit queued message' });
  expect(hold).toHaveBeenCalledWith({ threadId:'thr_one', queuedMessageId:'q1' });
  expect(slot.getByText('old.txt')).toBeTruthy();
  // The thread's permission mode is chosen in the main composer; the queued editor keeps the row's own.
  expect(editor.closest('[data-queued-message-inline-editor]')!.querySelector('[data-permission-picker]')).toBeNull();
  change(editor, { target:{ value:'Changed text' } }); fireEvent.click(slot.getByRole('button', { name:'Remove old.txt' })); fireEvent.click(slot.getByRole('button', { name:'Confirm queued message edit' }));
  await waitFor(() => expect(update).toHaveBeenCalledWith({ threadId:'thr_one', queuedMessageId:'q1', expectedUpdatedAt:7, model:'opus', reasoningLevel:'high', serviceTier:'default', permissionMode:'auto', input:[{ type:'text', text:'Changed text', mentions:[] }] }));
  await waitFor(() => expect(release).toHaveBeenCalledWith({ threadId:'thr_one', queuedMessageId:'q1' }));
  fireEvent.click(slot.getByRole('button', { name:'Edit queued message 1' })); fireEvent.keyDown(await slot.findByRole('textbox', { name:'Edit queued message' }), { key:'Escape' });
  await waitFor(() => expect(release).toHaveBeenCalledTimes(2)); expect(update).toHaveBeenCalledTimes(1);
});
it('edits a queued quote reply with the quote as a bar and only the note in the editor, keeping the quote on save', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'> Quoted line\n> second\n\nMy note', mentions:[] }], model:'opus', reasoningLevel:'high', serviceTier:'default', permissionMode:'auto', updatedAt:7 };
  const update = vi.fn(() => Promise.resolve({}));
  const { slot, recipients } = setup({ queuedMessages: { list: () => Promise.resolve([row]), experimental_holdForEdit: () => Promise.resolve({}), update, experimental_releaseEditHold: () => Promise.resolve({}) } }); fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', { name:'Edit queued message 1' }));
  const editor = await slot.findByRole('textbox', { name:'Edit queued message' });
  expect(editor.textContent).toBe('My note'); expect(slot.getByText(/Quoted line/)).toBeTruthy();
  change(editor, { target:{ value:'New note' } }); fireEvent.click(slot.getByRole('button', { name:'Confirm queued message edit' }));
  await waitFor(() => expect(update).toHaveBeenCalledWith(expect.objectContaining({ input:[expect.objectContaining({ type:'text', text:'> Quoted line\n> second\n\nNew note' })] })));
});
it('shows attachment count without a raw queue state', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Attached', mentions:[] }, { type:'localFile', path:'/one', name:'one.txt' }, { type:'localImage', path:'/two' }], state:'waiting', updatedAt:7 };
  const { slot, recipients } = setup({ queuedMessages:{ list: () => Promise.resolve([row]) } }); fireEvent.click(await recipients.findByRole('option'));
  expect(await slot.findByLabelText('2 attachments')).toBeTruthy();
  expect(slot.queryByText('waiting')).toBeNull();
});
it('collapses the queue and remembers the choice', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Waiting text', mentions:[] }], updatedAt:7 };
  const { slot, recipients } = setup({ queuedMessages:{ list: () => Promise.resolve([row]) } }); fireEvent.click(await recipients.findByRole('option'));
  expect(await slot.findByText('Waiting text')).toBeTruthy();
  fireEvent.click(slot.getByRole('button', { name:'Collapse queued messages' }));
  expect(slot.queryByText('Waiting text')).toBeNull();
  await waitFor(() => expect(localStorage.getItem('bb-plugin-answers:page:queue-collapsed')).toBe('true'));
  fireEvent.click(slot.getByRole('button', { name:'Toggle queued messages' }));
  expect(await slot.findByText('Waiting text')).toBeTruthy();
  await waitFor(() => expect(localStorage.getItem('bb-plugin-answers:page:queue-collapsed')).toBe('false'));
});
it('shows the scheduled time and changes it through the SDK', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Later text', mentions:[] }], updatedAt:7, sendAt:Date.now() + 2 * 86400000, state:'scheduled' };
  const update = vi.fn(() => Promise.resolve({}));
  const { slot, recipients } = setup({ queuedMessages:{ list: () => Promise.resolve([row]), update } }); fireEvent.click(await recipients.findByRole('option'));
  expect(await slot.findByText(/Scheduled for/)).toBeTruthy(); expect(slot.getByText(/in 2d/)).toBeTruthy();
  fireEvent.click(slot.getByRole('button', { name:'Change when queued message 1 sends' }));
  const was = new Date(row.sendAt - new Date(row.sendAt).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  expect((slot.getByLabelText('Send at') as HTMLInputElement).value).toBe(was);
  expect(slot.getByLabelText('Send at').closest('section[aria-label="Queued messages"]')).toBeNull();
  const at = new Date(Date.now() + 3 * 86400000); at.setSeconds(0, 0);
  const local = new Date(at.getTime() - at.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  change(slot.getByLabelText('Send at'), { target:{ value:local } }); fireEvent.click(slot.getByRole('button', { name:'Schedule' }));
  await waitFor(() => expect(update).toHaveBeenCalledWith({ threadId:'thr_one', queuedMessageId:'q1', expectedUpdatedAt:7, sendAt:at.getTime() }));
});
it('reports when opening a queue edit races dispatch', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Queued', mentions:[] }], updatedAt:7 };
  const hold = vi.fn(async () => { throw Object.assign(new Error('HTTP 409: already being sent'), { status:409 }); });
  const { slot, recipients } = setup({ queuedMessages:{ list: async () => [row], experimental_holdForEdit: hold } });
  fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', { name:'Edit queued message 1' }));
  expect((await slot.findByText('Already sent — cannot edit.')).getAttribute('role')).toBe('status');
});

it('releases a scheduled row when its new time races dispatch', async () => {
  const rows = [30, 60].map((minutes, i) => ({ id:`q${i}`, threadId:'thr_one', content:[{ type:'text', text:`row${i}`, mentions:[] }], updatedAt:7, state:'scheduled', sendAt:Date.now() + minutes * 60000 }));
  const update = vi.fn(async () => { throw Object.assign(new Error('HTTP 409: already being sent'), { status:409 }); });
  const { slot, recipients } = setup({ queuedMessages:{ list: async () => rows, update } });
  fireEvent.click(await recipients.findByRole('option'));
  fireEvent.keyDown(await slot.findByRole('button', { name:'Reorder queued message 2' }), { key:'ArrowUp' });
  fireEvent.click(within(await slot.findByRole('dialog', { name:'Change send time' })).getByRole('button', { name:/^Yes/ }));
  expect((await slot.findByText('Already sent — send time did not change.')).getAttribute('role')).toBe('status');
  await waitFor(() => expect(slot.container.querySelector('[data-lifted]')).toBeNull());
});

it('reorders queued messages with keyboard neighbours', async () => {
  const rows = ['q1','q2','q3'].map(id => ({ id, threadId:'thr_one', content:[{ type:'text', text:id, mentions:[] }], updatedAt:7 }));
  const reorder = vi.fn(() => Promise.resolve(rows));
  const { slot, recipients } = setup({ queuedMessages:{ list: () => Promise.resolve(rows), reorder } }); fireEvent.click(await recipients.findByRole('option'));
  fireEvent.keyDown(await slot.findByRole('button', { name:'Reorder queued message 2' }), { key:'ArrowUp' });
  await waitFor(() => expect(reorder).toHaveBeenCalledWith({ threadId:'thr_one', queuedMessageId:'q2', previousQueuedMessageId:null, nextQueuedMessageId:'q1' }));
  fireEvent.keyDown(slot.getByRole('button', { name:'Reorder queued message 2' }), { key:'ArrowDown' });
  await waitFor(() => expect(reorder).toHaveBeenCalledWith({ threadId:'thr_one', queuedMessageId:'q2', previousQueuedMessageId:'q3', nextQueuedMessageId:null }));
});
it('keeps pointer-dragged order through mid-flight polls and snaps back on 409 or error', async () => {
  const makeRows = (ids: string[]) => ids.map(id => ({ id, threadId:'thr_one', content:[{ type:'text', text:id, mentions:[] }], updatedAt:7 }));
  let serverRows = makeRows(['q1', 'q2']);
  let resolveReorder!: (value: unknown) => void;
  const list = vi.fn(() => Promise.resolve(serverRows));
  const reorder = vi.fn(() => new Promise(resolve => { resolveReorder = resolve; }));
  const { slot, recipients } = setup({ queuedMessages:{ list, reorder } });
  fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('q1');
  const order = () => Array.from(slot.container.querySelectorAll('[data-queue-row]')).map(el => el.getAttribute('data-queue-row'));
  const dragDown = async () => {
    const first = slot.container.querySelector('[data-queue-row="q1"]') as HTMLElement;
    const second = slot.container.querySelector('[data-queue-row="q2"]') as HTMLElement;
    const scrollBox = first.closest('.overflow-y-auto') as HTMLElement;
    scrollBox.style.overflowY = 'auto';
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === second) return { top:40, bottom:80, left:0, right:200, width:200, height:40, x:0, y:40, toJSON() {} } as DOMRect;
      if (this === scrollBox || this === document.documentElement) return { top:0, bottom:200, left:0, right:200, width:200, height:200, x:0, y:0, toJSON() {} } as DOMRect;
      return { top:0, bottom:40, left:0, right:200, width:200, height:40, x:0, y:0, toJSON() {} } as DOMRect;
    });
    const handle = within(first).getByRole('button', { name:/^Reorder queued message/ });
    try {
      await act(async () => { fireEvent.pointerDown(handle, { pointerId: 1, isPrimary: true, button: 0, clientX: 10, clientY: 20 }); });
      await act(async () => { fireEvent.pointerMove(document, { pointerId: 1, isPrimary: true, clientX: 10, clientY: 26 }); await new Promise(r => setTimeout(r, 50)); });
      await act(async () => { fireEvent.pointerMove(document, { pointerId: 1, isPrimary: true, clientX: 10, clientY: 65 }); await new Promise(r => setTimeout(r, 50)); });
      await act(async () => { fireEvent.pointerUp(document, { pointerId: 1, isPrimary: true, clientX: 10, clientY: 65 }); await new Promise(r => setTimeout(r, 70)); });
    } finally { rectSpy.mockRestore(); }
  };

  // (a) Mid-flight poll and stale first tick after successful reorder keep the dropped order.
  await dragDown();
  await waitFor(() => expect(order()).toEqual(['q2', 'q1']));
  await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:queue']); });
  expect(order()).toEqual(['q2', 'q1']);
  await act(async () => { resolveReorder(makeRows(['q2', 'q1'])); });
  expect(order()).toEqual(['q2', 'q1']);
});
it('snaps pointer-dragged order back on 409 already-being-sent and on other reorder errors', async () => {
  const rows = ['q1', 'q2'].map(id => ({ id, threadId:'thr_one', content:[{ type:'text', text:id, mentions:[] }], updatedAt:7 }));
  const reorder = vi.fn()
    .mockRejectedValueOnce(Object.assign(new Error('HTTP 409: Queued message is already being sent'), { status:409 }))
    .mockRejectedValueOnce(new Error('HTTP 500: Internal error'));
  const { slot, recipients } = setup({ queuedMessages:{ list: () => Promise.resolve(rows), reorder } });
  fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('q1');
  const order = () => Array.from(slot.container.querySelectorAll('[data-queue-row]')).map(el => el.getAttribute('data-queue-row'));
  const dragDown = async () => {
    const first = slot.container.querySelector('[data-queue-row="q1"]') as HTMLElement;
    const second = slot.container.querySelector('[data-queue-row="q2"]') as HTMLElement;
    const scrollBox = first.closest('.overflow-y-auto') as HTMLElement;
    scrollBox.style.overflowY = 'auto';
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === second) return { top:40, bottom:80, left:0, right:200, width:200, height:40, x:0, y:40, toJSON() {} } as DOMRect;
      if (this === scrollBox || this === document.documentElement) return { top:0, bottom:200, left:0, right:200, width:200, height:200, x:0, y:0, toJSON() {} } as DOMRect;
      return { top:0, bottom:40, left:0, right:200, width:200, height:40, x:0, y:0, toJSON() {} } as DOMRect;
    });
    const handle = within(first).getByRole('button', { name:/^Reorder queued message/ });
    try {
      await act(async () => { fireEvent.pointerDown(handle, { pointerId: 1, isPrimary: true, button: 0, clientX: 10, clientY: 20 }); });
      await act(async () => { fireEvent.pointerMove(document, { pointerId: 1, isPrimary: true, clientX: 10, clientY: 26 }); await new Promise(r => setTimeout(r, 50)); });
      await act(async () => { fireEvent.pointerMove(document, { pointerId: 1, isPrimary: true, clientX: 10, clientY: 65 }); await new Promise(r => setTimeout(r, 50)); });
      await act(async () => { fireEvent.pointerUp(document, { pointerId: 1, isPrimary: true, clientX: 10, clientY: 65 }); await new Promise(r => setTimeout(r, 70)); });
    } finally { rectSpy.mockRestore(); }
  };

  // (b) 409 "already being sent" with identical server ids reverts order and shows neutral status.
  await dragDown();
  await waitFor(() => expect(order()).toEqual(['q1', 'q2']));
  expect((await slot.findByText('Already sent — order did not change.')).getAttribute('role')).toBe('status');
  expect(slot.queryByRole('alert')).toBeNull();

  // (c) Non-409 error also reverts order and shows alert.
  await dragDown();
  await waitFor(() => expect(order()).toEqual(['q1', 'q2']));
  expect((await slot.findByRole('alert')).textContent).toContain('HTTP 500: Internal error');
});
it('lines scheduled messages up by send time and asks before moving one in time', async () => {
  const at = (minutes: number) => { const d = new Date(Date.now() + minutes * 60000); d.setSeconds(0, 0); return d.getTime(); };
  const row = (id: string, sendAt?: number) => ({ id, threadId:'thr_one', content:[{ type:'text', text:id, mentions:[] }], updatedAt:7, ...(sendAt ? { sendAt, state:'scheduled' } : {}) });
  const rows: any[] = [row('late', at(60)), row('now'), row('soon', at(30))];
  const update = vi.fn(({ queuedMessageId, sendAt }: any) => { rows.find(item => item.id === queuedMessageId).sendAt = sendAt; return Promise.resolve({}); }), reorder = vi.fn(() => Promise.resolve(rows));
  const { slot, recipients } = setup({ queuedMessages:{ list: () => Promise.resolve(rows.map(item => ({ ...item }))), update, reorder } }); fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('late');
  const order = () => Array.from(slot.container.querySelectorAll('[aria-label^="Reorder queued message"]')).map(handle => handle.closest('li')!.textContent!.match(/now|soon|late/)![0]);
  expect(order()).toEqual(['now', 'soon', 'late']);
  fireEvent.keyDown(slot.getByRole('button', { name:'Reorder queued message 3' }), { key:'ArrowUp' });
  const dialog = await slot.findByRole('dialog', { name:'Change send time' });
  // While the owner decides, the dropped row stays lifted at its drop place; Cancel lets it go back.
  expect(order()).toEqual(['now', 'late', 'soon']); expect(slot.container.querySelector('[data-lifted]')?.textContent).toContain('late');
  // The queue list clips its rows, so the popover lives outside it.
  expect(dialog.closest('section[aria-label="Queued messages"]')).toBeNull();
  fireEvent.click(within(dialog).getByRole('button', { name:'Cancel' }));
  expect(slot.queryByRole('dialog', { name:'Change send time' })).toBeNull(); expect(update).not.toHaveBeenCalled(); expect(reorder).not.toHaveBeenCalled();
  expect(order()).toEqual(['now', 'soon', 'late']); expect(slot.container.querySelector('[data-lifted]')).toBeNull();
  // 'late' moved above 'soon' leads it now: the default lands 3 minutes before, the menu offers more.
  fireEvent.keyDown(slot.getByRole('button', { name:'Reorder queued message 3' }), { key:'ArrowUp' });
  const moved = await slot.findByRole('dialog', { name:'Change send time' });
  // Labels say how far 'late' itself moves: from 60 minutes out to 27 is −33 min.
  expect(within(moved).getByRole('button', { name:/^Yes/ }).textContent).toContain('−33 min');
  fireEvent.click(within(moved).getByRole('button', { name:'Other send times' }));
  fireEvent.click(slot.getByRole('menuitem', { name:/−40 min/ }));
  await waitFor(() => expect(update).toHaveBeenCalledWith(expect.objectContaining({ queuedMessageId:'late', sendAt:at(30) - 10 * 60000 })));
  // The held row settles once its new time arrives (the next step reads that time).
  await waitFor(() => expect(slot.getByText('late').closest('li')!.textContent).toContain('in 20m'));
  expect(order()).toEqual(['now', 'late', 'soon']);
  // An unscheduled message dropped below a scheduled one gets a time after it.
  fireEvent.keyDown(slot.getByRole('button', { name:'Reorder queued message 1' }), { key:'ArrowDown' });
  fireEvent.click(within(await slot.findByRole('dialog', { name:'Change send time' })).getByRole('button', { name:/^Yes/ }));
  await waitFor(() => expect(update).toHaveBeenCalledWith(expect.objectContaining({ queuedMessageId:'now', sendAt:at(20) + 3 * 60000 })));
  expect(reorder).not.toHaveBeenCalled();
});
it('keeps a moved message between its new neighbours when they are closer than three minutes', async () => {
  const minute = (n: number) => { const d = new Date(Date.now() + n * 60000); d.setSeconds(0, 0); return d.getTime(); };
  const row = (id: string, sendAt: number) => ({ id, threadId:'thr_one', content:[{ type:'text', text:id, mentions:[] }], updatedAt:7, sendAt, state:'scheduled' });
  const rows = [row('a', minute(30)), row('b', minute(33)), row('c', minute(40))];
  const update = vi.fn(() => Promise.resolve({}));
  const { slot, recipients } = setup({ queuedMessages:{ list: () => Promise.resolve(rows), update } }); fireEvent.click(await recipients.findByRole('option'));
  fireEvent.keyDown(await slot.findByRole('button', { name:'Reorder queued message 3' }), { key:'ArrowUp' });
  const yes = within(await slot.findByRole('dialog', { name:'Change send time' })).getByRole('button', { name:/^Yes/ });
  expect(yes.textContent).toContain('−9 min');
  fireEvent.click(yes);
  await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  const sendAt = (update.mock.calls[0] as any)[0].sendAt;
  expect(sendAt).toBeGreaterThan(minute(30)); expect(sendAt).toBeLessThan(minute(33));
});
it('moves a message ahead of one due within minutes to halfway there', async () => {
  const soon = Date.now() + 2 * 60000, late = Date.now() + 60 * 60000;
  const rows = [{ id:'soon', threadId:'thr_one', content:[{ type:'text', text:'soon', mentions:[] }], updatedAt:7, sendAt:soon, state:'scheduled' }, { id:'late', threadId:'thr_one', content:[{ type:'text', text:'late', mentions:[] }], updatedAt:7, sendAt:late, state:'scheduled' }];
  const update = vi.fn(() => Promise.resolve({}));
  const { slot, recipients } = setup({ queuedMessages:{ list: () => Promise.resolve(rows), update } }); fireEvent.click(await recipients.findByRole('option'));
  fireEvent.keyDown(await slot.findByRole('button', { name:'Reorder queued message 2' }), { key:'ArrowUp' });
  const dialog = await slot.findByRole('dialog', { name:'Change send time' });
  expect(within(dialog).queryByRole('button', { name:'Other send times' })).toBeNull();
  fireEvent.click(within(dialog).getByRole('button', { name:/^Yes/ }));
  await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  const sendAt = (update.mock.calls[0] as any)[0].sendAt;
  expect(sendAt).toBeGreaterThan(Date.now()); expect(sendAt).toBeLessThan(soon);
});
it('shows sidebar project, worktree branch, and context remaining', async () => {
  const thread = { id:'thr_one', projectId:'pr_one', environment:{ name:'Checkout', branchName:'answers/3g', isWorktree:true }, parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'idle', runtimeStatus:'idle', queuedWork:'none', hasPendingInteraction:false, indicator:'none', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false } };
  const { slot, recipients } = setup({ sidebarThreads:{ threads:[thread], projects:[{ id:'pr_one', name:'Plugins' }] }, context: () => Promise.resolve({ usage:{ usedTokens:380, modelContextWindow:1000, estimated:false } }) }); fireEvent.click(await recipients.findByRole('option'));
  expect(await slot.findByText('Plugins')).toBeTruthy(); expect(slot.getByText('answers/3g').parentElement!.getAttribute('title')).toBe('Worktree'); fireEvent.click(await slot.findByRole('button', { name:'Context window 38% used' })); expect(slot.getByRole('dialog', { name:'Context window' }).textContent).toContain('62% left');
});

it('updates the open thread directory and branch when the sidebar environment changes', async () => {
  const thread = { id:'thr_one', title:'One', projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'idle', runtimeStatus:'idle', queuedWork:'none', hasPendingInteraction:false, indicator:'none', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false }, environment:{ id:'env_old', path:'/work/old-repo', branchName:'main', name:'Old', isWorktree:false } };
  const status = ({ keys }: any) => Object.fromEntries(keys.map((id: string) => [id, { outcome:'available', workspace:{ branch:{ currentBranch:id === 'env_old' ? 'main' : 'feature/new', defaultBranch:'main' }, workingTree:{ fileCount:0, files:[], hasUncommittedChanges:false }, mergeBase:null } }]));
  const { slot, recipients } = setup({ sidebarThreads:{ threads:[thread], projects:[{ id:'pr_one', name:'Project' }] }, rpc:{ status } });
  fireEvent.click(await recipients.findByRole('option'));
  expect(await slot.findByText('old-repo')).toBeTruthy();
  expect(await slot.findByText('main')).toBeTruthy();
  try {
    sidebarOverride.threads = [{ ...thread, environment:{ id:'env_new', path:'/work/new-repo/', branchName:'stale', name:'New', isWorktree:true } }];
    act(() => { sidebarOverride.listeners.forEach(listener => listener()); });
    expect(await slot.findByText('new-repo')).toBeTruthy();
    expect(await slot.findByText('feature/new')).toBeTruthy();
    expect(slot.queryByText('old-repo')).toBeNull();
    expect(slot.queryByText('main')).toBeNull();
  } finally { sidebarOverride.threads = undefined; }
});

it('keeps the context ring through a failed read or one without usage', async () => {
  let visible = true;
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visible ? 'visible' : 'hidden');
  const context = vi.fn(async () => ({ usage:{ usedTokens:380, modelContextWindow:1000, estimated:false } }) as any);
  const thread = { id:'thr_one', projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'idle', runtimeStatus:'idle', queuedWork:'none', hasPendingInteraction:false, indicator:'none', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false } };
  const { slot, recipients } = setup({ context, sidebarThreads:{ threads:[thread], projects:[] } }); fireEvent.click(await recipients.findByRole('option'));
  expect(await slot.findByRole('button', { name:'Context window 38% used' })).toBeTruthy();
  const reread = async (answer: () => Promise<any>) => { context.mockImplementationOnce(answer); visible = false; act(() => { document.dispatchEvent(new Event('visibilitychange')); }); visible = true; act(() => { document.dispatchEvent(new Event('visibilitychange')); }); await waitFor(() => expect(context.mock.results.at(-1)?.type).toBe('return')); await act(async () => { await Promise.resolve(); }); };
  const calls = context.mock.calls.length;
  await reread(async () => { throw new Error('busy'); });
  await reread(async () => ({ usage:null }));
  expect(context.mock.calls.length).toBe(calls + 2);
  expect(slot.getByRole('button', { name:'Context window 38% used' })).toBeTruthy();
});
it('winds the context ring down to 0 after a compaction instead of dropping it', async () => {
  let compactedAt: number | null = null;
  const context = vi.fn(async () => ({ usage:{ usedTokens:380, modelContextWindow:1000, estimated:false } }) as any);
  const thread = { id:'thr_one', projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'idle', runtimeStatus:'idle', queuedWork:'none', hasPendingInteraction:false, indicator:'none', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false } };
  const { slot, recipients } = setup({ context, rpc: { contextStamp: () => ({ stamp: compactedAt ? 1 : 0, compactedAt }) }, sidebarThreads:{ threads:[thread], projects:[] } }); fireEvent.click(await recipients.findByRole('option'));
  expect(await slot.findByRole('button', { name:'Context window 38% used' })).toBeTruthy();
  context.mockImplementation(async () => ({ usage:null }));
  compactedAt = Date.now() + 1000;
  await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:context']); });
  expect(await slot.findByRole('button', { name:'Context window 0% used' })).toBeTruthy();
});
it('pauses queue and context polling while hidden and refetches when visible', async () => {
  let visible = true;
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visible ? 'visible' : 'hidden');
  const queue = vi.fn(async () => [{ id:'q1', threadId:'thr_one', content:[], sendAt:null, updatedAt:1 }]);
  const context = vi.fn(async () => ({ usage:null }));
  const thread = { id:'thr_one', projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'active', runtimeStatus:'active', queuedWork:'none', hasPendingInteraction:false, indicator:'runtime', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false } };
  const { slot, recipients } = setup({ queuedMessages:{ list:queue }, context, sidebarThreads:{ threads:[thread], projects:[] } });
  fireEvent.click(await recipients.findByRole('option'));
  await waitFor(() => expect(queue).toHaveBeenCalledOnce());
  await waitFor(() => expect(context).toHaveBeenCalledOnce());
  vi.useFakeTimers();
  try {
    act(() => { visible = false; document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => { vi.advanceTimersByTime(60000); });
    expect(queue).toHaveBeenCalledOnce(); expect(context).toHaveBeenCalledOnce();
    act(() => { visible = true; document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => {});
    expect(queue).toHaveBeenCalledTimes(2); expect(context).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); slot.unmount(); }
});

it('offers Stop only while the chat’s own turn runs, not for its background work', async () => {
  const idle = { id:'thr_one', projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'idle', runtimeStatus:'idle', queuedWork:'none', hasPendingInteraction:false, indicator:'background-command', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:1, planMode:0 } };
  const first = setup({ sidebarThreads:{ threads:[idle], projects:[] } });
  fireEvent.click(await first.recipients.findByRole('option'));
  await first.slot.findByRole('button', { name:'Send message' });
  expect(first.slot.queryByRole('button', { name:'Stop' })).toBeNull();
  first.slot.unmount();
  const second = setup({ sidebarThreads:{ threads:[{ ...idle, status:'active', runtimeStatus:'active', indicator:'runtime' }], projects:[] } });
  fireEvent.click(await second.recipients.findByRole('option'));
  expect(await within(second.slot.container).findByRole('button', { name:'Stop' })).toBeTruthy();
});

it('keeps settled older pages without refetching them on item invalidation', async () => {
  const { slot, recipients, list } = setup({ list: input => input.cursor ? { items:[{ ...base, id:'ans_old', question:'Old question' }], nextCursor:null } : { items:[base], nextCursor:'1|ans_one' } });
  fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', { name:'Load earlier' }));
  await slot.findByText('Old question');
  const olderCalls = () => list.mock.calls.filter(([input]) => input.cursor === '1|ans_one').length;
  expect(olderCalls()).toBe(1);
  // The page stops its query in an effect that may still be pending when its text appears: flush it before invalidating.
  await act(async () => {});
  await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items']); });
  expect(olderCalls()).toBe(1);
  expect(slot.getByText('Old question')).toBeTruthy();
});

it('never polls provider usage', async () => {
  const usageLimits = vi.fn(async () => ({}));
  const slot = renderSlot({ component: Inbox }, {}, { rpc: { recipients: () => ({ recipients:[one] }), list: () => ({ items:[], nextCursor:null }) }, sdk: { system:{ usageLimits } } } as any);
  await slot.findByRole('listbox', { name:'Recipients' });
  vi.useFakeTimers();
  try { await act(async () => { vi.advanceTimersByTime(600000); }); expect(usageLimits).not.toHaveBeenCalled(); }
  finally { vi.useRealTimers(); slot.unmount(); }
});
it('does not re-render the history cards while typing in the composer or when the sidebar updates', async () => {
  const items = ['one', 'two', 'three'].map((name, i) => ({ ...base, id:`ans_${name}`, question:`Question ${name}`, answer:`Answer ${name}`, createdAt:1000 + i, answeredAt:1000 + i }));
  const { slot, recipients } = setup({ list: () => ({ items, nextCursor:null }) }); fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('Answer three'); await waitFor(() => expect(slot.getAllByRole('textbox', { name:'Send message' })).toHaveLength(1));
  const editor = slot.getByRole('textbox', { name:'Send message' });
  await act(async () => { await new Promise(done => setTimeout(done, 50)); });
  const settled = cards.renders; expect(settled).toBeGreaterThanOrEqual(3);
  for (const value of ['H', 'He', 'Hel', 'Hell', 'Hello']) change(editor, { target:{ value } });
  await waitFor(() => expect(localStorage.getItem('bb-plugin-answers:page:compose:thr_one') ?? '').toContain('Hello'));
  expect(cards.renders).toBe(settled);
});
it('polls the queue every 5 s while a row is scheduled, else every 30 s', async () => {
  let visible = true;
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visible ? 'visible' : 'hidden');
  const draft: any = { id:'q1', threadId:'thr_one', content:[], sendAt:null, updatedAt:1 };
  const queue = vi.fn(async () => [draft]);
  const thread = { id:'thr_one', projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'active', runtimeStatus:'active', queuedWork:'none', hasPendingInteraction:false, indicator:'runtime', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false } };
  const { slot, recipients } = setup({ queuedMessages:{ list:queue }, sidebarThreads:{ threads:[thread], projects:[] } });
  fireEvent.click(await recipients.findByRole('option'));
  await waitFor(() => expect(queue).toHaveBeenCalledOnce());
  vi.useFakeTimers();
  try {
    // Toggling visibility re-runs the queue effects under fake timers, so any poll they start is controlled here.
    act(() => { visible = false; document.dispatchEvent(new Event('visibilitychange')); });
    act(() => { visible = true; document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => {}); await act(async () => {});
    const idle = queue.mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(29000); });
    expect(queue.mock.calls.length).toBe(idle);
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(queue.mock.calls.length).toBe(idle + 1);
    queue.mockImplementation(async () => [{ ...draft, sendAt: Date.now() + 600000 }]);
    act(() => { visible = false; document.dispatchEvent(new Event('visibilitychange')); });
    act(() => { visible = true; document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => {}); await act(async () => {});
    const scheduled = queue.mock.calls.length;
    for (let tick = 0; tick < 3; tick++) await act(async () => { vi.advanceTimersByTime(5000); });
    expect(queue.mock.calls.length - scheduled).toBe(3);
  } finally { vi.useRealTimers(); slot.unmount(); }
});
it('refetches only the recipients when a thread is read in bb', async () => {
  const thread = { id:'thr_one', projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'idle', runtimeStatus:'idle', queuedWork:'none', hasPendingInteraction:false, indicator:'none', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false } };
  const recipientsRpc = vi.fn(() => ({ recipients: [one] }));
  const { slot, recipients, list } = setup({ rpc: { recipients: recipientsRpc }, sidebarThreads: { threads:[thread], projects:[] } });
  fireEvent.click(await recipients.findByRole('option'));
  await waitFor(() => expect(list).toHaveBeenCalled());
  const beforeRecipients = recipientsRpc.mock.calls.length, beforeList = list.mock.calls.length;
  try {
    sidebarOverride.threads = [{ ...thread, isUnread: true }];
    slot.rerender(<Inbox />);
    await waitFor(() => expect(recipientsRpc.mock.calls.length).toBe(beforeRecipients + 1));
    expect(list).toHaveBeenCalledTimes(beforeList);
  } finally { sidebarOverride.threads = undefined; }
});
it('marks an open thread read without re-fetching what the server invalidation already refreshes', async () => {
  const markThreadRead = vi.fn(() => ({ ok: true, batch: null, count: 0 })), onBulkRead = vi.fn();
  const recipientsRpc = vi.fn(() => ({ recipients: [one] }));
  // Inbox calls markThreadRead only when a host passes onBulkRead, as the Answers panel does.
  const { recipients, list } = setup({ props: { onBulkRead }, rpc: { markThreadRead, recipients: recipientsRpc } });
  fireEvent.click(await recipients.findByRole('option'));
  await waitFor(() => expect(list).toHaveBeenCalled());
  const beforeList = list.mock.calls.length, beforeRecipients = recipientsRpc.mock.calls.length;
  fireEvent.click(recipients.getByRole('option'));
  await waitFor(() => expect(markThreadRead).toHaveBeenCalledWith({ threadId: 'thr_one' }));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(list).toHaveBeenCalledTimes(beforeList); expect(recipientsRpc).toHaveBeenCalledTimes(beforeRecipients);
});
it('does not remove drafts belonging to other threads when an inbox opens', async () => {
  const drafts = Object.fromEntries(Array.from({ length: 55 }, (_, i) => [`thr_${i}`, { text: `Draft ${i}`, files: [] }]));
  localStorage.setItem('bb-plugin-answers:page:compose', JSON.stringify({ ...drafts, thr_empty: { text: '', files: [] } }));
  setup();
  expect(localStorage.getItem('bb-plugin-answers:page:compose')).toBeNull();
  expect(localStorage.getItem('bb-plugin-answers:page:compose:thr_54')).toContain('Draft 54');
  expect(localStorage.getItem('bb-plugin-answers:page:compose:thr_4')).toBeNull();
});

it('groups a waiting question with the steers its turn took into one card', () => {
  const waiting = { ...base, status:'waiting' as const, turnId:'t1', answer:null, answerSeq:null };
  const groups = groupItems([waiting, { ...waiting, id:'ans_two', questionSeq:3 }, { ...waiting, id:'ans_three', turnId:'t2', questionSeq:5 }]);
  expect(groups.map(group => group.map(item => item.id))).toEqual([['ans_one', 'ans_two'], ['ans_three']]);
});
it('quotes another thread\'s message under its caption while the turn works on it', async () => {
  const update = { ...base, id:'ans_tell', kind:'update' as const, status:'waiting' as const, question:'[bb message from thread:thr_m] Task from the owner', questionSeq:null, answer:null, answerSeq:null, trigger:{ kind:'agent' as const, sourceId:'thr_m', sourceTitle:'Manager' } };
  const { slot, recipients } = setup({ list: () => ({ items:[update], nextCursor:null }) });
  fireEvent.click(await recipients.findByRole('option'));
  const quote = await waitFor(() => { const node = document.querySelector('[data-history-ids="ans_tell"] [data-agent-message]'); expect(node).toBeTruthy(); return node as HTMLElement; });
  expect(quote.textContent).toBe('Task from the owner');
  // Dimmed like the other robots, never at full strength.
  expect(slot.getByLabelText('Working on the message').closest('.opacity-60')).toBeTruthy();
});

it('shows owed answers, collapses, jumps and confirms answered', async () => {
  const old = { ...base, id:'ans_old', status:'deferred' as const, question:'Older **question**', answer:null, interim:'Working', createdAt:Date.now()-3600000 };
  let owed = [{id:old.id,question:old.question,createdAt:old.createdAt,interim:true}];
  const settleOwed = vi.fn(() => { owed=[]; return {ok:true}; });
  const {slot,recipients} = setup({list:()=>({items:[base,old],nextCursor:null}),rpc:{owed:()=>({items:owed}),settleOwed}});
  fireEvent.click(await recipients.findByRole('option'));
  const card = within(await slot.findByRole('region',{name:'Answers owed'}));
  expect(card.getByText('1 answer owed')).toBeTruthy(); expect(card.getByText('1h')).toBeTruthy(); expect(card.getByText('Older question')).toBeTruthy();
  fireEvent.click(card.getByRole('button',{name:'Toggle answers owed'})); expect(card.queryByRole('button',{name:'Jump'})).toBeNull();
  fireEvent.click(card.getByRole('button',{name:'Toggle answers owed'}));
  fireEvent.click(card.getByRole('button',{name:'Jump'}));
  await waitFor(()=>expect(document.querySelector('[data-history-ids~="ans_old"]')?.hasAttribute('data-flash')).toBe(true));
  fireEvent.click(card.getByRole('button',{name:'Answered'}));
  await waitFor(()=>expect(settleOwed).toHaveBeenCalledWith({id:'ans_old',action:'answered'}));
  await waitFor(()=>expect(slot.queryByRole('region',{name:'Answers owed'})).toBeNull());
});
it('holds the owed card back while the chat or its background work still runs', async () => {
  const thread = { id:'thr_one', projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'idle', runtimeStatus:'idle', queuedWork:'none', hasPendingInteraction:false, indicator:'background-command', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:1, planMode:0 } };
  const owed = { owed:()=>({items:[{id:'ans_old',question:'Older',createdAt:Date.now()-3600000,interim:true}]}) };
  const first = setup({list:()=>({items:[base],nextCursor:null}),rpc:owed,sidebarThreads:{threads:[thread],projects:[]}});
  fireEvent.click(await first.recipients.findByRole('option')); await first.slot.findByRole('button',{name:'Send message'});
  expect(first.slot.queryByRole('region',{name:'Answers owed'})).toBeNull();
  first.slot.unmount();
  const second = setup({list:()=>({items:[base],nextCursor:null}),rpc:owed,sidebarThreads:{threads:[{...thread,indicator:'none',activity:{...thread.activity,backgroundCommands:0}}],projects:[]}});
  fireEvent.click(await second.recipients.findByRole('option'));
  expect(await second.slot.findByRole('region',{name:'Answers owed'})).toBeTruthy();
});
it('dismisses owed rows and excludes the newest card already showing its robot', async () => {
  const latest = {...base,status:'deferred' as const,answer:null,interim:'Working'};
  const rows=[{id:'ans_old',question:'Older',createdAt:Date.now(),interim:false},{id:base.id,question:base.question,createdAt:base.createdAt,interim:true}];
  const settleOwed=vi.fn(()=>({ok:true}));
  const {slot,recipients}=setup({list:()=>({items:[latest],nextCursor:null}),rpc:{owed:()=>({items:rows}),settleOwed}});
  fireEvent.click(await recipients.findByRole('option')); await slot.findByText('Working');
  const card=within(await slot.findByRole('region',{name:'Answers owed'}));
  await waitFor(()=>expect(card.getByText('1 answer owed')).toBeTruthy());
  expect(card.queryByText(base.question)).toBeNull();
  fireEvent.click(card.getByRole('button',{name:'Dismiss'}));
  await waitFor(()=>expect(settleOwed).toHaveBeenCalledWith({id:'ans_old',action:'dismissed'}));
});

it('keeps the newest deferred question visible when it has no interim robot', async () => {
  const latest = {...base,status:'deferred' as const,answer:null,interim:null};
  const {slot,recipients}=setup({list:()=>({items:[latest],nextCursor:null}),rpc:{owed:()=>({items:[{id:base.id,question:base.question,createdAt:base.createdAt,interim:false}]})}});
  fireEvent.click(await recipients.findByRole('option'));
  const card=within(await slot.findByRole('region',{name:'Answers owed'}));
  expect(card.getByText('1 answer owed')).toBeTruthy();
  expect(card.getByRole('button',{name:'Jump'})).toBeTruthy();
});

it('keeps a newly revealed history row mounted on subsequent renders', () => {
  const onJump = () => {}, first = { group: [base] };
  const slot = renderSlot({ component: History }, { groups: [first], flash: null, markId: null, settled: true, onJump });
  const added = { group: [{ ...base, id: 'ans_reveal', kind: 'for_me' as const, question: 'New agent question' }] };
  slot.rerender(<History groups={[first, added]} flash={null} markId={null} settled onJump={onJump} />);
  const row = slot.container.querySelector('[data-history-ids="ans_reveal"]');
  expect(row).toBeTruthy();
  slot.rerender(<History groups={[first, added]} flash="ans_reveal" markId={null} settled onJump={onJump} />);
  expect(slot.container.querySelector('[data-history-ids="ans_reveal"]')).toBe(row);
});

it('does not slide in a switched chat\'s rows while the previous chat\'s rows are still shown at mount', () => {
  const onJump = () => {}, slid = (slot: ReturnType<typeof renderSlot>) => slot.container.querySelectorAll('.starting\\:translate-y-full').length;
  const old = { group: [{ ...base, kind: 'update' as const, id: 'ans_old' }] }, mine = (id: string) => ({ group: [{ ...base, kind: 'update' as const, id, threadId: 'thr_two' }] });
  const slot = renderSlot({ component: History }, { threadId: 'thr_two', groups: [old], flash: null, markId: null, settled: true, onJump });
  slot.rerender(<History threadId="thr_two" groups={[mine('ans_a'), mine('ans_b')]} flash={null} markId={null} settled onJump={onJump} />);
  expect(slid(slot)).toBe(0);
  slot.rerender(<History threadId="thr_two" groups={[mine('ans_a'), mine('ans_b'), mine('ans_c')]} flash={null} markId={null} settled onJump={onJump} />);
  expect(slid(slot)).toBe(1);
});

it('ignores identical page deliveries without dropping other pages', () => {
  const page = { items: [base], nextCursor: 'older' }, older = { items: [], nextCursor: null };
  const old = { threadId: 'thr_one', pages: [page, older] };
  expect(receivePage(old, 'thr_one', 0, page)).toBe(old);
  expect(receivePage(old, 'thr_two', 0, page)).not.toBe(old);
  expect(receivePage(old, 'thr_one', 0, { ...page }).pages).toEqual([page, older]);
});

it('coalesces scroll anchor scans within an animation frame', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  try {
    const { slot, recipients } = setup(); fireEvent.click(await recipients.findByRole('option'));
    await slot.findByText('Answer one');
    const view = slot.getByRole('list', { name: 'History' }).closest('.overflow-auto') as HTMLElement;
    vi.spyOn(view, 'clientHeight', 'get').mockReturnValue(500);
    const scan = vi.spyOn(view, 'querySelectorAll');
    fireEvent.scroll(view); fireEvent.scroll(view); fireEvent.scroll(view);
    expect(scan.mock.calls.filter(([selector]) => selector.includes('[data-history-ids]'))).toHaveLength(0);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
    expect(scan.mock.calls.filter(([selector]) => selector.includes('[data-history-ids]'))).toHaveLength(1);
  } finally { vi.unstubAllGlobals(); }
});

it('measures every history card before freezing any on width resize', async () => {
  const callbacks: (() => void)[] = [];
  vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { callbacks.push(callback); } observe() {} disconnect() {} });
  let width = 400;
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width);
  try {
    const { slot, recipients } = setup(); fireEvent.click(await recipients.findByRole('option')); await slot.findByText('Answer one');
    const rows = Array.from(slot.getByRole('list', { name: 'History' }).children) as HTMLElement[];
    let measured = 0;
    rows.forEach(row => Object.defineProperty(row, 'offsetHeight', { get: () => { if (measured < rows.length) expect(rows.every(card => !card.style.contentVisibility)).toBe(true); measured++; return 100; } }));
    width = 300;
    act(() => callbacks.forEach(run => run()));
    expect(measured).toBeGreaterThanOrEqual(rows.length);
    expect(rows.every(row => row.style.contentVisibility === 'auto')).toBe(true);
  } finally { vi.unstubAllGlobals(); }
});

it('flips a growing quote popup and fits it to a narrowed chat', async () => {
  const observers: { callback: () => void; nodes: Element[] }[] = [];
  vi.stubGlobal('ResizeObserver', class { entry; constructor(callback: () => void) { this.entry = { callback, nodes: [] as Element[] }; observers.push(this.entry); } observe(node: Element) { this.entry.nodes.push(node); } disconnect() {} });
  let width = 600, popupHeight = 50;
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function(this: HTMLElement) { return this.getAttribute('role') === 'dialog' ? popupHeight : 0; });
  const rect = { top: 300, bottom: 320, left: 20, right: 100, width: 80, height: 20 } as DOMRect;
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [rect] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => rect });
  try {
    const { slot, recipients } = setup(); fireEvent.click(await recipients.findByRole('option')); await slot.findByText('Answer one');
    const body = slot.container.querySelector('[data-agent-body]')!;
    const range = document.createRange(); range.selectNodeContents(body); window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
    fireEvent.mouseUp(body); fireEvent.click(slot.getByRole('button', { name: 'Comment' }));
    const popup = await slot.findByRole('dialog', { name: 'Quote reply' });
    const top = parseFloat(popup.style.top);
    popupHeight = 200;
    act(() => observers.filter(o => o.nodes.includes(popup)).forEach(o => o.callback()));
    expect(parseFloat(popup.style.top)).toBeLessThan(top);
    width = 300;
    act(() => observers.filter(o => !o.nodes.includes(popup)).forEach(o => o.callback()));
    await waitFor(() => expect(popup.style.width).toBe('284px'));
  } finally { window.getSelection()?.removeAllRanges(); vi.unstubAllGlobals(); }
});

it('does not redraw the queue preview while typing', async () => {
  let reads = 0;
  const row = { id: 'q_memo', threadId: 'thr_one', updatedAt: 1, get content() { reads++; return [{ type: 'text', text: 'Stable preview', mentions: [] }]; } };
  const { slot, recipients } = setup({ queuedMessages: { list: async () => [row] } });
  fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('Stable preview');
  await act(async () => {});
  const before = reads;
  change(slot.getByRole('textbox', { name: 'Send message' }), { target: { value: 'Typing' } });
  expect(reads).toBe(before);
});

it('rereads the queue after deletion without refreshing history', async () => {
  let rows = [{ id: 'q_no_refresh', threadId: 'thr_one', content: [{ type: 'text', text: 'Delete without refresh', mentions: [] }], updatedAt: 1 }];
  const queueList = vi.fn(async () => rows);
  const { slot, recipients, list } = setup({ queuedMessages: { list: queueList, delete: async () => { rows = []; } } });
  fireEvent.click(await recipients.findByRole('option')); await slot.findByText('Delete without refresh'); await slot.findAllByText('Answer one');
  const calls = list.mock.calls.length, queueCalls = queueList.mock.calls.length;
  fireEvent.click(slot.getByRole('button', { name: 'Delete queued message 1' }));
  await waitFor(() => expect(queueList.mock.calls.length).toBeGreaterThan(queueCalls));
  expect(list.mock.calls.length).toBe(calls);
});

it('keeps a dragged queue row inside the visible list', async () => {
  const { keepInList } = await import('./inbox');
  const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 100, width: 100, height: bottom - top });
  const args = (y: number) => ({ transform: { x: 12, y, scaleX: 1, scaleY: 1 }, draggingNodeRect: rect(100, 140), scrollableAncestorRects: [rect(50, 200)] }) as any;
  expect(keepInList(args(30))).toMatchObject({ x: 0, y: 30 });
  expect(keepInList(args(500))).toMatchObject({ y: 60 });
  expect(keepInList(args(-500))).toMatchObject({ y: -50 });
});

it('shows a sub-session title without a top-level contact', async () => {
  localStorage.setItem('bb-plugin-answers:page:selected', JSON.stringify('thr_example_child'));
  const { slot } = setup({ recipients: [], list: () => ({ items:[{...base,threadId:'thr_example_child',threadTitle:'Child session'}],nextCursor:null }) });
  await waitFor(() => expect(slot.container.querySelector('[data-chat-column]')?.textContent).toContain('Child session'));
  expect(slot.queryByText('Untitled thread')).toBeNull();
});
it('gives the history and the composer back the scroll bar width on the right, so both sides of the chat read the same', async () => {
  const { slot, recipients } = setup();
  fireEvent.click(await recipients.findByRole('option'));
  const history = await slot.findByRole('list', { name:'History' });
  expect(history.closest<HTMLElement>('[data-chat-column]')!.style.getPropertyValue('--scrollbar')).toMatch(/^\d+px$/);
  expect(history.className.split(' ')).toEqual(expect.arrayContaining(['pl-4', 'pr-[max(0px,calc(1rem-var(--scrollbar,0px)))]']));
  // The composer stack keeps the same 1rem on both sides (no scroll bar in jsdom, so the full 16px on the right).
  const stack = slot.container.querySelector<HTMLElement>('[data-composer-stack]')!;
  expect(stack.className.split(' ')).toContain('pl-4'); expect(stack.style.paddingRight).toBe('16px');
});

it.each(['send', 'steer', 'draft', 'schedule'])('keeps model choices per thread and passes execution for %s', async mode => {
  const two = { ...one, threadId: 'thr_two', threadTitle: 'Two' };
  const thread = { activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: false }, projectId: 'pr_one', providerId: 'provider_example', status: 'idle', environment: { id: 'env_example' } };
  const { slot, recipients, send } = setup({ defaultExecutionOptions: async () => ({ permissionMode: 'auto' }), recipients: [one, two], sidebarThreads: { threads: [{ ...thread, id: 'thr_one', title: 'One' }, { ...thread, id: 'thr_two', title: 'Two' }], projects: [] }, events: { list: () => Promise.resolve([{ data: { execution: { model: 'model-current', reasoningLevel: 'medium', serviceTier: 'default' } } }]) } });
  fireEvent.click((await recipients.findAllByRole('option'))[0]);
  const picker = await slot.findByRole('button', { name: 'model-current' });
  expect(picker.closest('[data-composer-toolbar]')).toBeTruthy();
  expect(picker.getAttribute('data-provider-change')).toBe('true');
  expect(JSON.parse(picker.getAttribute('data-routing')!)).toEqual({ kind: 'environment', environmentId: 'env_example' });
  fireEvent.click(await slot.findByRole('button', { name:'auto' }));
  fireEvent.click(picker);
  fireEvent.click(recipients.getAllByRole('option')[1]);
  await slot.findByRole('button', { name: 'model-current' });
  expect(slot.queryByRole('button', { name: 'model-chosen' })).toBeNull();
  expect(await slot.findByRole('button', { name:'auto' })).toBeTruthy();
  fireEvent.click(recipients.getAllByRole('option')[0]);
  await slot.findByRole('button', { name: 'model-chosen' });
  change(slot.getByRole('textbox', { name: 'Send message' }), { target: { value: 'Hello' } });
  if (mode === 'send') fireEvent.click(slot.getByRole('button', { name: 'Send message' }));
  else {
    fireEvent.click(slot.getByRole('button', { name: 'More send options' }));
    fireEvent.click(slot.getByRole('menuitem', { name: mode === 'steer' ? 'Steer' : mode === 'draft' ? 'Save draft' : 'Send later…' }));
    if (mode === 'schedule') { change(slot.getByLabelText('Send at'), { target: { value: '2099-01-01T12:00' } }); fireEvent.click(slot.getByRole('button', { name: 'Schedule' })); }
  }
  await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ permissionMode:'full', model: 'model-chosen', reasoningLevel: 'high', serviceTier: 'priority' })));
  expect(slot.getByRole('button', { name: 'model-chosen' })).toBeTruthy();
  await waitFor(() => expect(JSON.parse(localStorage.getItem('bb-plugin-answers:page:compose:thr_one')!).draft.execution.model).toBe('model-chosen'));
});
it('uses the provider default for a thread without a previous execution', async () => {
  const { slot, recipients, send } = setup({ sidebarThreads: { threads: [{ activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: false }, id: 'thr_one', title: 'One', providerId: 'provider_example', projectId: 'pr_one', status: 'idle', host: { id: 'host_example' } }], projects: [] }, events: { list: () => Promise.resolve([]) }, providers: { models: () => Promise.resolve({ models: [{ model: 'model-default', isDefault: true, defaultReasoningEffort: 'medium' }] }) } });
  fireEvent.click(await recipients.findByRole('option'));
  const picker = await slot.findByRole('button', { name: 'model-default' });
  expect(JSON.parse(picker.getAttribute('data-routing')!)).toEqual({ kind: 'host', hostId: 'host_example' });
  expect(slot.container.querySelector('[data-permission-picker]')).toBeNull();
  change(slot.getByRole('textbox', { name:'Send message' }), { target:{ value:'Hello' } });
  fireEvent.click(slot.getByRole('button', { name:'Send message' }));
  await waitFor(() => expect(send).toHaveBeenCalled());
  expect(send.mock.calls[0][0]).not.toHaveProperty('permissionMode');
});
it('renders a separate drag overlay without adding a sortable row', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Queued note', mentions:[] }], sendAt:null, updatedAt:1 };
  const { slot, recipients } = setup({ queuedMessages:{ list: async () => [row] } });
  fireEvent.click(await recipients.findByRole('option'));
  const handle = await slot.findByRole('button', { name:'Reorder queued message 1' });
  const source = slot.container.querySelector('[data-queue-row="q1"]')!;
  vi.spyOn(source, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 10, 180, 40));
  const pointer = (node: Node, type: string, clientY: number) => fireEvent(node, Object.assign(
    new MouseEvent(type, {bubbles:true, cancelable:true, button:0, clientX:22, clientY}),
    {isPrimary:true},
  ));
  pointer(handle, 'pointerdown', 20);
  pointer(document, 'pointermove', 30);
  await waitFor(() => expect(slot.container.querySelector('[data-queue-drag-overlay="q1"]')).toBeTruthy());
  expect(slot.container.querySelectorAll('[data-queue-row]')).toHaveLength(1);
  expect(source.classList.contains('opacity-0')).toBe(true);
  pointer(document, 'pointercancel', 30);
  await waitFor(() => expect(slot.container.querySelector('[data-queue-drag-overlay]')).toBeNull());
  expect(source.classList.contains('opacity-0')).toBe(false);
  // PointerSensor keeps its capture-phase click listener briefly after cancellation.
  await new Promise(resolve => setTimeout(resolve, 60));
});

it.each([
  { direction:'up', source:3, initialScroll:80, finalScroll:0, delta:-96, top:100, target:'q1' },
  { direction:'down', source:0, initialScroll:0, finalScroll:80, delta:96, top:140, target:'q4' },
])('clamps the overlay and hits the edge row after scrolling $direction', async ({
  source, initialScroll, finalScroll, delta, top, target,
}) => {
  const { keepInList } = await import('./inbox');
  const { rectIntersection } = await import('@dnd-kit/core');
  const rowRect = (index: number, scroll: number) => new DOMRect(10,100 + index * 40 - scroll,180,40);
  const overlay = rowRect(source,initialScroll);
  const ids = ['q1','q2','q3','q4'];
  const candidates = ids.filter((_,index) => index !== source);
  const droppableRects = new Map(candidates.map(id => [id,rowRect(ids.indexOf(id),finalScroll)]));
  const transform = keepInList({
    activatorEvent:null, active:null, over:null, containerNodeRect:null, windowRect:null,
    overlayNodeRect:overlay, scrollableAncestors:[],
    transform:{x:12,y:delta,scaleX:1,scaleY:1},
    draggingNodeRect:overlay,
    activeNodeRect:rowRect(source,finalScroll),
    scrollableAncestorRects:[new DOMRect(10,100,180,80)],
  });
  const collisionRect = new DOMRect(overlay.x + transform.x,overlay.y + transform.y,overlay.width,overlay.height);
  expect([collisionRect.left,collisionRect.top,collisionRect.bottom]).toEqual([10,top,top + 40]);
  expect(rectIntersection({
    collisionRect,
    droppableRects,
    active:{id:ids[source]!, data:{current:undefined}, rect:{current:{initial:overlay,translated:collisionRect}}},
    pointerCoordinates:null,
    droppableContainers:candidates.map(id => ({id,key:id,data:{current:undefined},disabled:false,node:{current:null},rect:{current:droppableRects.get(id)!}})),
  })[0]?.id).toBe(target);
});

it('keeps the queue drag handle visible without hover, so touch screens and light themes show it', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Queued note', mentions:[] }], sendAt:null, updatedAt:1 };
  const { slot, recipients } = setup({ queuedMessages:{ list: async () => [row] } });
  fireEvent.click(await recipients.findByRole('option'));
  const handle = await slot.findByRole('button', { name:'Reorder queued message 1' });
  expect(handle.querySelector('[data-icon="DragDropVertical"], svg')!.getAttribute('class') ?? '').not.toMatch(/(^|\s)opacity-0(\s|$)/);
});

async function selectPassage(options: Parameters<typeof setup>[0] = {}) {
  const result = setup(options); fireEvent.click(await result.recipients.findByRole('option')); await result.slot.findByText('Answer one');
  const body = result.slot.container.querySelector<HTMLElement>('[data-agent-body]')!;
  const range = document.createRange(); range.selectNodeContents(body);
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => ({ top: 20, bottom: 40, left: 20 }) });
  window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
  fireEvent.mouseUp(body); return { ...result, body };
}
it('shows selection actions without opening a dialog or moving focus', async () => {
  const before = document.activeElement, { slot } = await selectPassage();
  expect(slot.getByRole('toolbar', { name: 'Selected passage' })).toBeTruthy();
  for (const name of ['Add to chat', 'Add to reply pool', 'Comment', 'Save']) expect(within(slot.getByRole('toolbar')).getByRole('button', { name })).toBeTruthy();
  expect(slot.queryByRole('dialog', { name: 'Quote reply' })).toBeNull(); expect(document.activeElement).toBe(before);
});
it('opens the selected quote only on Comment', async () => {
  const { slot } = await selectPassage(); fireEvent.click(slot.getByRole('button', { name: 'Comment' }));
  expect(within(slot.getByRole('dialog', { name: 'Quote reply' })).getByText('Answer one')).toBeTruthy();
});
it('adds a selection directly to the pool with its source', async () => {
  const poolAdd = vi.fn(() => ({ id: 'pool_example' })); const { slot } = await selectPassage({ rpc: { poolAdd } });
  fireEvent.click(slot.getByRole('button', { name: 'Add to reply pool' }));
  await waitFor(() => expect(poolAdd).toHaveBeenCalledWith({ threadId: 'thr_one', itemId: 'ans_one', quoteSeq: 2, quote: 'Answer one', note: '' }));
});
it('saves the selected assistant passage', async () => {
  const save = vi.fn(() => ({ ok: true })); const { slot } = await selectPassage({ rpc: { save } });
  fireEvent.click(within(slot.getByRole('toolbar')).getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith({ threadId: 'thr_one', seq: 2, role: 'assistant', text: 'Answer one' }));
  expect((await slot.findByRole('status')).textContent).toBe('Saved');
});
it('hides selection Save without a sequence', async () => {
  const { slot, body } = await selectPassage(); delete body.dataset.seq; fireEvent.mouseUp(body);
  expect(within(slot.getByRole('toolbar')).queryByRole('button', { name: 'Save' })).toBeNull();
});
it('appends a Markdown quote to the existing thread draft and focuses it', async () => {
  const { slot, body } = await selectPassage(); const editor = slot.getByRole('textbox', { name: 'Send message' });
  change(editor, { target: { value: 'Existing' } }); fireEvent.mouseUp(body);
  fireEvent.click(slot.getByRole('button', { name: 'Add to chat' }));
  await waitFor(() => expect(JSON.parse(localStorage.getItem('bb-plugin-answers:page:compose:thr_one')!).draft.text).toBe('Existing\n\n> Answer one\n\n'));
  expect(document.activeElement).toBe(editor);
});
it.each(['collapse', 'Escape'])('dismisses the bar on %s', async mode => {
  const { slot, body } = await selectPassage(); expect(slot.getByRole('toolbar', { name: 'Selected passage' })).toBeTruthy();
  if (mode === 'Escape') fireEvent.keyDown(body, { key: 'Escape' }); else { window.getSelection()!.removeAllRanges(); fireEvent.mouseUp(body); }
  expect(slot.queryByRole('toolbar', { name: 'Selected passage' })).toBeNull();
});
it('portals the desktop chat header and inline search into the page toolbar', async () => {
  const title = document.createElement('div'), search = document.createElement('div'), actions = document.createElement('div');
  const toolbar = document.createElement('div'); toolbar.append(title, search, actions); document.body.append(toolbar);
  try {
    const { slot, recipients } = setup({ props: { toolbarTargets: { title, search, actions } } }); fireEvent.click(await recipients.findByRole('option')); await slot.findByText('Answer one');
    expect(title.textContent).toContain('One');
    expect(slot.queryByRole('button', { name: 'Open thread' })).toBeNull();
    expect(slot.container.querySelector('[data-conversation-header]')).toBeNull();
    fireEvent.click(within(search).getByRole('button', { name: 'Search conversation' }));
    expect(within(search).getByRole('textbox', { name: 'Search conversation' })).toBeTruthy();
  } finally { toolbar.remove(); }
});
it('keeps phone search inline before the thread actions without an Open thread link', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  try {
    const { slot, recipients } = setup(); fireEvent.click(await recipients.findByRole('option')); await slot.findByText('Answer one');
    const search = slot.getByRole('button', { name: 'Search conversation' }); fireEvent.click(search);
    const input = slot.getByRole('textbox', { name: 'Search conversation' });
    expect(input.parentElement).toBe(search.parentElement);
    expect(slot.queryByRole('button', { name: 'Open thread' })).toBeNull();
    expect(slot.container.querySelector('[data-conversation-header]')).toBeNull();
  } finally { vi.unstubAllGlobals(); }
});

it('reaches selection actions with Tab from a selected message', async () => {
  const { slot } = await selectPassage(); fireEvent.keyDown(document, { key: 'Tab' });
  expect(document.activeElement).toBe(within(slot.getByRole('toolbar')).getByRole('button', { name: 'Add to chat' }));
});
it('captures touch selections through the debounced selectionchange listener', async () => {
  const { slot, body } = await selectPassage(); fireEvent.keyDown(body, { key: 'Escape' });
  expect(slot.queryByRole('toolbar')).toBeNull(); fireEvent(document, new Event('selectionchange'));
  expect(await slot.findByRole('toolbar', { name: 'Selected passage' })).toBeTruthy();
});

it('recalls prompt history with Up and restores the current draft with Down', async () => {
 const promptHistory=vi.fn(async () => [{id:'prompt_example',createdAt:1,input:[{type:'text',text:'Previous prompt',mentions:[]},{type:'localFile',path:'/example.txt',name:'example.txt'}]}]);
 const {slot,recipients}=setup({promptHistory}); fireEvent.click(await recipients.findByRole('option'));
 const editor=slot.getByRole('textbox',{name:'Send message'}); editor.focus();
 fireEvent.keyDown(editor,{key:'ArrowUp'});
 await waitFor(() => expect(editor.textContent).toBe('Previous prompt'));
 expect(slot.getByText('example.txt')).toBeTruthy();
 const selection=window.getSelection()!,range=document.createRange(); range.setStart(editor,0); range.collapse(true); selection.removeAllRanges(); selection.addRange(range);
 fireEvent.keyDown(editor,{key:'ArrowDown'});
 await waitFor(() => expect(editor.textContent).toBe(''));
 expect(slot.queryByText('example.txt')).toBeNull(); expect(promptHistory).toHaveBeenCalledWith({threadId:'thr_one',limit:'100'});
});

it('hands off to a new thread with source metadata and selects it; cancel restores the provider', async () => {
 const spawn=vi.fn(async()=>({id:'thr_new_example'}));
 const {slot,recipients,send}=setup({spawn,sidebarThreads:{threads:[{id:'thr_one',title:'One',displayTitle:'One',projectId:'pr_one',providerId:'provider_example',status:'idle',activity:{workflows:0,backgroundAgents:0,backgroundCommands:0,planMode:false},environment:{id:'env_example'}}],projects:[]},events:{list:async()=>[{data:{execution:{model:'handoff-current',reasoningLevel:'medium'}}}]}});
 fireEvent.click(await recipients.findByRole('option'));
 fireEvent.click(await slot.findByRole('button',{name:'handoff-current'}));
 expect(await slot.findByText('Handoff to new thread')).toBeTruthy();
 fireEvent.click(slot.getByRole('button',{name:'Exit handoff'}));
 expect(slot.queryByText('Handoff to new thread')).toBeNull();
 fireEvent.click(await slot.findByRole('button',{name:'handoff-current'}));
 change(slot.getByRole('textbox',{name:'Send message'}),{target:{value:'Continue the work'}});
 fireEvent.click(slot.getByRole('button',{name:'Send message'}));
 await waitFor(()=>expect(spawn).toHaveBeenCalledWith(expect.objectContaining({projectId:'pr_one',environment:{type:'reuse',environmentId:'env_example'},providerId:'provider_other',model:'model-chosen',reasoningLevel:'high',serviceTier:'priority',input:[{type:'text',text:'Continue from @thread:thr_one\n\nContinue the work',mentions:[{start:14,end:29,resource:{kind:'thread',threadId:'thr_one',projectId:'pr_one',label:'One'}}]}]})));
 expect(send).not.toHaveBeenCalled();
 await waitFor(()=>expect(localStorage.getItem('bb-plugin-answers:page:selected')).toContain('thr_new_example'));
});

it('opens the selected full transcript and returns to the mounted feed at its scroll position', async () => {
  const {slot,recipients} = setup();
  fireEvent.click(await recipients.findByRole('option')); await slot.findByText('Answer one');
  const feed = slot.getByRole('list', {name:'History'}), scroller = feed.closest('.overflow-auto') as HTMLElement;
  scroller.scrollTop = 123;
  fireEvent.click(slot.getByRole('button', {name:'Full transcript'}));
  expect(slot.getByRole('region', {name:'Full transcript'}).querySelector('[data-thread-chat]')?.getAttribute('data-thread-chat')).toBe('thr_one');
  expect(scroller.getAttribute('aria-hidden')).toBe('true');
  fireEvent.click(slot.getByRole('button', {name:'Back to Agent Hub'}));
  await waitFor(() => expect(scroller.scrollTop).toBe(123));
  expect(slot.getByRole('list', {name:'History'})).toBe(feed);
  expect(slot.queryByRole('region', {name:'Full transcript'})).toBeNull();
});
it('puts a steer straight into the running turn card instead of a separate sending row', async () => {
  const running = { ...base, id:'ans_running', status:'waiting' as const, question:'First ask', turnId:'turn_example', answer:null, answerSeq:null, answerSource:null };
  const thread = { activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: false }, projectId: 'pr_one', providerId: 'provider_example', status: 'active', environment: { id: 'env_example' } };
  const { slot, recipients } = setup({ list: () => ({ items:[running], nextCursor:null }), send: () => new Promise(() => {}), sidebarThreads: { threads: [{ ...thread, id: 'thr_one', title: 'One' }], projects: [] } });
  fireEvent.click((await recipients.findAllByRole('option'))[0]);
  await slot.findByText('First ask');
  change(slot.getByRole('textbox', { name: 'Send message' }), { target: { value: 'Also check this' } });
  fireEvent.click(slot.getByRole('button', { name: 'More send options' }));
  fireEvent.click(slot.getByRole('menuitem', { name: 'Steer' }));
  const bubble = await waitFor(() => slot.getAllByText('Also check this').find(node => !node.closest('[role=textbox]'))!);
  expect(bubble.closest('[aria-label="Sending"]')).toBeNull();
  expect(bubble.closest('li')).toBe(slot.getByText('First ask').closest('li'));
});
it.each([false,true])('selection action preference %s preserves the selection',async selectionActions=>{
 const {slot}=await selectPassage({rpc:{getPreferences:()=>({selectionActions})}});
 expect(!!slot.queryByRole('toolbar',{name:'Selected passage'})).toBe(selectionActions);
 expect(window.getSelection()!.toString()).toContain('Answer one');
});
it.each([false,true])('background grouping preference %s changes cards',async groupBackgroundUpdates=>{
 const {slot,recipients}=setup({rpc:{getPreferences:()=>({groupBackgroundUpdates})},list:()=>({items:[quiet(3,'Final report'),quiet(2,'Second report'),quiet(1,'First report')],nextCursor:null})});
 fireEvent.click(await recipients.findByRole('option'));
 await slot.findByText('Final report');
 expect(!!slot.container.querySelector('[data-update-group]')).toBe(groupBackgroundUpdates);
 if(!groupBackgroundUpdates) {expect(slot.getByText('First report')).toBeTruthy();expect(slot.getByText('Second report')).toBeTruthy();}
});

it('restores the thread\'s permission mode too when the owner leaves a handoff', async () => {
 const {slot,recipients}=setup({defaultExecutionOptions:async()=>({permissionMode:'auto'}),sidebarThreads:{threads:[{id:'thr_one',title:'One',displayTitle:'One',projectId:'pr_one',providerId:'provider_example',status:'idle',activity:{workflows:0,backgroundAgents:0,backgroundCommands:0,planMode:false},environment:{id:'env_example'}}],projects:[]},events:{list:async()=>[{data:{execution:{model:'handoff-current',reasoningLevel:'medium'}}}]}});
 fireEvent.click(await recipients.findByRole('option'));
 fireEvent.click(await slot.findByRole('button',{name:'handoff-current'}));
 fireEvent.click(await slot.findByRole('button',{name:'auto'}));
 expect(await slot.findByRole('button',{name:'full'})).toBeTruthy();
 fireEvent.click(slot.getByRole('button',{name:'Exit handoff'}));
 expect(await slot.findByRole('button',{name:'auto'})).toBeTruthy();
});
it('moves the main composer message into its thread reply pool and clears it', async () => {
  const poolAdd = vi.fn(() => ({ id: 'pool_example' }));
  const { slot, recipients, send } = setup({ rpc: { poolAdd } });
  fireEvent.click(await recipients.findByRole('option'));
  const editor = await slot.findByRole('textbox', { name: 'Send message' });
  change(editor, { target: { value: 'Collect this message' } });
  fireEvent.click(slot.getByRole('button', { name: 'More send options' }));
  fireEvent.click(slot.getByRole('menuitem', { name: 'Add to reply pool' }));
  await waitFor(() => expect(poolAdd).toHaveBeenCalledWith({ threadId: 'thr_one', quote: '', note: 'Collect this message', attachments: [] }));
  await waitFor(() => expect(editor.textContent).toBe(''));
  expect(send).not.toHaveBeenCalled();
});

it('keeps a chat running, only out of sight, while its voice input is busy, so bb does not cancel the transcription', async () => {
 const people=[0,1].map(i=>({...one,threadId:`thr_example_${i}`,threadTitle:`Example ${i}`}));
 const {slot,recipients}=setup({recipients:people,list:input=>({items:[{...base,id:`ans_${input.threadId}`,threadId:input.threadId,question:input.threadId}],nextCursor:null})});
 const open=async(i:number)=>{fireEvent.click(await recipients.findByRole('option',{name:new RegExp(`Example ${i}`)}));await slot.findByText(`thr_example_${i}`);};
 const wrapper=()=>slot.getByText('thr_example_0').closest('[inert]') as HTMLElement;
 await open(0);
 act(()=>{window.dispatchEvent(new CustomEvent(VOICE_BUSY,{detail:{threadId:'thr_example_0',active:true}}));});
 await open(1);
 expect(wrapper().style.display).toBe(''); expect(wrapper().classList.contains('hidden')).toBe(true);
 act(()=>{window.dispatchEvent(new CustomEvent(VOICE_BUSY,{detail:{threadId:'thr_example_0',active:false}}));});
 await waitFor(()=>expect(wrapper().style.display).toBe('none'));
});
it('keeps five chats mounted, pauses hidden reads and restores DOM, composer, expansion and scroll', async () => {
 const people=Array.from({length:6},(_,i)=>({...one,threadId:`thr_example_${i}`,threadTitle:`Example ${i}`}));
 localStorage.setItem('bb-plugin-answers:page:compose',JSON.stringify({thr_example_0:{text:'',files:[{type:'localFile',path:'/tmp/example.txt',name:'example.txt'}]}}));
 let answer='Original answer';
 const {slot,recipients,list}=setup({recipients:people,list:input=>({items:[{...base,id:`ans_${input.threadId}`,threadId:input.threadId,question:input.threadId,answer}],nextCursor:input.threadId==='thr_example_0' && !input.cursor?'1|ans_example_old':null})});
 const open=async(i:number)=>{fireEvent.click(await recipients.findByRole('option',{name:new RegExp(`Example ${i}`)}));await slot.findByText(`thr_example_${i}`);};
 await open(0);const editor=slot.getByRole('textbox',{name:'Send message'}), history=slot.getByRole('list',{name:'History'}), scroll=history.closest('.overflow-auto') as HTMLElement;
 change(editor,{target:{value:'Kept draft'}});scroll.scrollTop=123;
 await open(1);const before=list.mock.calls.filter(([input])=>input.threadId==='thr_example_0' && input.view==='all').length;
 const renders=cards.byThread.thr_example_0;answer='Updated answer';
 await slot.behavior.experimental_invalidateRpc(['answers:items']);
 expect(cards.byThread.thr_example_0).toBe(renders);
 expect(list.mock.calls.filter(([input])=>input.threadId==='thr_example_0' && input.view==='all')).toHaveLength(before);
 await open(0);expect(slot.getByRole('list',{name:'History'})).toBe(history);expect(slot.getByRole('textbox',{name:'Send message'})).toBe(editor);expect(editor.textContent).toBe('Kept draft');expect(slot.getByText('example.txt')).toBeTruthy();expect(scroll.scrollTop).toBe(123);
 await waitFor(()=>expect(within(history).getByText('Updated answer')).toBeTruthy());
 await waitFor(()=>expect(list.mock.calls.filter(([input])=>input.threadId==='thr_example_0' && input.view==='all')).toHaveLength(before+1));
 for(const i of [1,2,3,4,5])await open(i);
 expect(history.isConnected).toBe(false);
 localStorage.setItem('bb-plugin-answers:page:scroll',JSON.stringify({thr_example_0:{top:77,depth:2}}));
 await open(0);expect(slot.getByRole('list',{name:'History'})).not.toBe(history);
 await waitFor(()=>expect(list.mock.calls.some(([input])=>input.threadId==='thr_example_0' && input.cursor==='1|ans_example_old')).toBe(true));
});

it('keeps expanded updates and the full transcript across cached chat switches', async()=>{
 const people=[one,{...one,threadId:'thr_example',threadTitle:'Example'}];
 const {slot,recipients}=setup({recipients:people,list:input=>({items:input.threadId==='thr_one'?[after,quiet(3,'Third report'),quiet(2,'Second report'),quiet(1,'First report')]:[{...base,id:'ans_example',threadId:'thr_example'}],nextCursor:null})});
 fireEvent.click(await recipients.findByRole('option',{name:/One/}));const toggle=await slot.findByRole('button',{name:/3 background updates/});fireEvent.click(toggle);
 fireEvent.click(slot.getByRole('button',{name:'Full transcript'}));const transcript=slot.getByRole('region',{name:'Full transcript'});
 fireEvent.click(recipients.getByRole('option',{name:/Example/}));await slot.findByRole('list',{name:'History'});
 fireEvent.click(recipients.getByRole('option',{name:/One/}));expect(slot.getByRole('region',{name:'Full transcript'})).toBe(transcript);
 fireEvent.click(slot.getByRole('button',{name:'Back to Agent Hub'}));expect(slot.getByRole('button',{name:/3 background updates/})).toBe(toggle);expect(toggle.getAttribute('aria-expanded')).toBe('true');
});
it('keeps a chat of background updates at its New divider, right above the first unread, when an older read page arrives', async () => {
  const jump = async () => { const button = await waitFor(() => { const node = document.querySelector('[aria-label="Jump to unread"]') as HTMLElement; expect(node.className).not.toContain('invisible'); return node; }); fireEvent.click(button); };
  const observers: (() => void)[] = [];
  vi.stubGlobal('ResizeObserver', class { constructor(private callback: () => void) { observers.push(() => this.callback()); } observe() {} disconnect() {} });
  const tops = new WeakMap<Element, number>(); const divider = 700;
  // A detached element has no box, as in a browser: its rect reads all zeros.
  const spies = [
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500),
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400),
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(3000),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return tops.get(this) ?? 0; }),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { tops.set(this, value); }),
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) { return this.hasAttribute('data-new') ? divider : 0; }),
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const top = !this.isConnected ? 0 : this.hasAttribute('data-new') ? divider - (tops.get(this.closest('.overflow-auto')!) ?? 0) + 50 : this.classList.contains('overflow-auto') ? 50 : 0;
      return { top, bottom: 0, left:0, right:0, width:0, height:0 } as DOMRect;
    }),
  ];
  try {
    const update = (n: number, readAt: number | null) => ({ ...between, id:`ans_u${n}`, answer:`Report ${n}`, readAt, createdAt:asked + n * minute, answeredAt:asked + n * minute });
    const { slot, recipients } = setup({ list: (input: any) => input.cursor ? { items:[update(1, 1), update(0, 1)], nextCursor:null } : { items:[5, 4, 3, 2].map(n => update(n, null)), nextCursor:'1|ans_u2' } });
    fireEvent.click(await recipients.findByRole('option')); await slot.findByRole('list', { name:'History' });
    const first = await waitFor(() => { const node = document.querySelector('[data-new]'); expect(node).not.toBeNull(); return node!; });
    const scroller = document.querySelector('[aria-label=History]')!.closest('.overflow-auto')!;
    await waitFor(() => expect(tops.get(scroller)).toBe(3000)); // opened at the newest
    const ids = () => Array.from(document.querySelectorAll('[data-new], [data-history-ids]')).flatMap(node => node.hasAttribute('data-new') ? ['new'] : node.getAttribute('data-history-ids')!.split(' '));
    await waitFor(() => expect(ids()).toContain('ans_u0')); // the older read page joined the chat
    expect(first.isConnected).toBe(true); expect(ids().indexOf('new')).toBe(ids().indexOf('ans_u2') - 1); expect(ids().indexOf('ans_u1')).toBeLessThan(ids().indexOf('new'));
    await jump(); expect(tops.get(scroller)).toBe(divider); // the button lands right above the first unread
    observers.forEach(observe => observe());
    expect(tops.get(scroller)).toBe(divider);
  } finally { spies.forEach(spy => spy.mockRestore()); vi.unstubAllGlobals(); }
});
it('keeps the reader at their place when an older page arrives above after the open position was released', async () => {
  const jump = async () => { const button = await waitFor(() => { const node = document.querySelector('[aria-label="Jump to unread"]') as HTMLElement; expect(node.className).not.toContain('invisible'); return node; }); fireEvent.click(button); };
  const observers: (() => void)[] = [];
  vi.stubGlobal('ResizeObserver', class { constructor(private callback: () => void) { observers.push(() => this.callback()); } observe() {} disconnect() {} });
  const tops = new WeakMap<Element, number>(); let shift = 0;
  const spies = [
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500),
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400),
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(3000),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return tops.get(this) ?? 0; }),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { tops.set(this, value); }),
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) { return this.hasAttribute('data-new') ? 700 + shift : 0; }),
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (!this.isConnected) return { top:0, bottom:0, left:0, right:0, width:0, height:0 } as DOMRect;
      const off = this.hasAttribute('data-new') ? 700 + shift : this.hasAttribute('data-history-ids') ? 710 + shift : null, top = off === null ? (this.classList.contains('overflow-auto') ? 50 : 0) : off - (tops.get(this.closest('.overflow-auto')!) ?? 0) + 50;
      return { top, bottom: off === null ? 0 : top + 100, left:0, right:0, width:0, height:0 } as DOMRect;
    }),
  ];
  try {
    const update = (n: number, readAt: number | null) => ({ ...between, id:`ans_u${n}`, answer:`Report ${n}`, readAt, createdAt:asked + n * minute, answeredAt:asked + n * minute });
    let release!: (value: object) => void;
    const { slot, recipients } = setup({ list: (input: any) => input.cursor ? new Promise(r => { release = r; }) : { items:[5, 4, 3, 2].map(n => update(n, null)), nextCursor:'1|ans_u2' } });
    fireEvent.click(await recipients.findByRole('option')); await slot.findByRole('list', { name:'History' });
    const scroller = document.querySelector('[aria-label=History]')!.closest('.overflow-auto')!;
    await waitFor(() => expect(tops.get(scroller)).toBe(3000));
    await jump(); expect(tops.get(scroller)).toBe(700);
    fireEvent.scroll(scroller); await new Promise(r => requestAnimationFrame(() => r(0))); fireEvent.wheel(scroller); // the reader acts: the hold ends
    await waitFor(() => expect(release).toBeTypeOf('function'));
    shift = 400; await act(async () => { release({ items:[update(1, 1), update(0, 1)], nextCursor:null }); }); await new Promise(r => setTimeout(r, 50));
    observers.forEach(observe => observe());
    expect(tops.get(scroller)).toBe(1100);
  } finally { spies.forEach(spy => spy.mockRestore()); vi.unstubAllGlobals(); }
});
it('keeps a reader at the newest in place when the reach back over quiet updates adds an older page after the hold ended', async () => {
  const tops = new WeakMap<Element, number>(); let height = 3000;
  const spies = [
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500),
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return tops.get(this) ?? 0; }),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { tops.set(this, value); }),
  ];
  try {
    let release!: (value: object) => void;
    const { slot, recipients } = setup({ list: (input: any) => input.cursor ? new Promise(r => { release = r; }) : { items:[quiet(3, 'Third report'), quiet(2, 'Second report')], nextCursor:'1|ans_u2' } });
    fireEvent.click(await recipients.findByRole('option')); await slot.findByRole('list', { name:'History' });
    const scroller = document.querySelector('[aria-label=History]')!.closest('.overflow-auto')!;
    await waitFor(() => expect(tops.get(scroller)).toBe(3000));
    fireEvent.wheel(scroller); // the reader acts: the hold on the newest ends
    await waitFor(() => expect(release).toBeTypeOf('function'));
    height = 3400; await act(async () => { release({ items:[quiet(1, 'First report')], nextCursor:null }); }); await new Promise(r => setTimeout(r, 50));
    expect(tops.get(scroller)).toBe(3400);
  } finally { spies.forEach(spy => spy.mockRestore()); }
});
it('keeps the remembered message in place when an older page joins its run of updates and the row is rebuilt', async () => {
  localStorage.setItem('bb-plugin-answers:page:scroll', JSON.stringify({ thr_one: { top:5, depth:1, anchor:'ans_u3', offset:0 } }));
  const observers: (() => void)[] = [];
  vi.stubGlobal('ResizeObserver', class { constructor(private callback: () => void) { observers.push(() => this.callback()); } observe() {} disconnect() {} });
  const tops = new WeakMap<Element, number>();
  // A detached element has no box, as in a browser: its rect reads all zeros.
  const spies = [
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500),
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400),
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(3000),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return tops.get(this) ?? 0; }),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { tops.set(this, value); }),
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const row = this.hasAttribute('data-history-ids'), top = !this.isConnected ? 0 : row ? 710 - (tops.get(this.closest('.overflow-auto')!) ?? 0) + 50 : this.classList.contains('overflow-auto') ? 50 : 0;
      return { top, bottom: row && this.isConnected ? top + 100 : 0, left:0, right:0, width:0, height:0 } as DOMRect;
    }),
  ];
  try {
    const update = (n: number) => ({ ...between, id:`ans_u${n}`, answer:`Report ${n}`, readAt:1, createdAt:asked + n * minute, answeredAt:asked + n * minute });
    const { slot, recipients } = setup({ list: (input: any) => input.cursor ? { items:[update(1), update(0)], nextCursor:null } : { items:[5, 4, 3, 2].map(update), nextCursor:'1|ans_u2' } });
    fireEvent.click(await recipients.findByRole('option')); await slot.findByRole('list', { name:'History' });
    const scroller = document.querySelector('[aria-label=History]')!.closest('.overflow-auto')!;
    await waitFor(() => expect(tops.get(scroller)).toBe(710));
    await waitFor(() => expect(document.querySelector('[data-history-ids~="ans_u0"]')).not.toBeNull()); // the older page joined the run
    observers.forEach(observe => observe());
    expect(tops.get(scroller)).toBe(710);
  } finally { spies.forEach(spy => spy.mockRestore()); vi.unstubAllGlobals(); localStorage.removeItem('bb-plugin-answers:page:scroll'); }
});
it('starts a run of updates at the first unread, so older read updates stay above it', async () => {
  const { conversation } = await import('./inbox');
  const update = (n: number, readAt: number | null) => [{ ...between, id:`ans_u${n}`, answer:`Report ${n}`, readAt, createdAt:asked + n * minute, answeredAt:asked + n * minute }];
  const ids = (entries: any[]) => entries.map(e => e.group.map((i: any) => i.id).join('+'));
  const groups = [update(0, 1), update(1, 1), update(2, null), update(3, null), update(4, null)];
  expect(ids(conversation(groups as any, false, [], false, null, true, 'ans_u2').entries)).toEqual(['ans_u0+ans_u1', 'ans_u2+ans_u3+ans_u4']);
  expect(ids(conversation(groups as any, false, [], false, null, true).entries)).toEqual(['ans_u0+ans_u1+ans_u2+ans_u3+ans_u4']);
});

// jsdom has no layout: each History row is 300 high and the New divider 40, stacked in DOM order inside a 500 high view.
function stackLayout() {
  const tops = new WeakMap<Element, number>();
  const list = () => document.querySelector('[aria-label=History]'), view = () => list()?.closest('.overflow-auto') ?? null;
  const offsets = () => { const map = new Map<Element, number>(); let y = 0; for (const el of Array.from(list()?.children ?? [])) { map.set(el, y); y += el.hasAttribute('data-new') ? 40 : 300; } return { map, total: y }; };
  const rowOf = (el: Element) => { let node: Element | null = el; while (node && node.parentElement !== list()) node = node.parentElement; return node; };
  const zero = { top:0, bottom:0, left:0, right:0, width:0, height:0 } as DOMRect;
  const spies = [
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500),
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400),
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) { return this === view() ? offsets().total : 0; }),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return tops.get(this) ?? 0; }),
    // A browser clamps the scroll position to the content.
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { tops.set(this, Math.max(0, Math.min(value, this === view() ? offsets().total - 500 : 0))); }),
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) { return offsets().map.get(this) ?? 0; }),
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (!this.isConnected) return zero;
      if (this === view()) return { ...zero, top:0, bottom:500 } as DOMRect;
      const row = list() ? rowOf(this) : null, off = row ? offsets().map.get(row) : undefined; if (!row || off === undefined) return zero;
      const top = off - (tops.get(view()!) ?? 0), height = row.hasAttribute('data-new') ? 40 : 300;
      return { ...zero, top, bottom: top + height, height } as DOMRect;
    }),
  ];
  return { scroller: () => view() as HTMLElement, top: () => tops.get(view()!) ?? 0, restore: () => spies.forEach(spy => spy.mockRestore()) };
}
// An answered message of the owner's chat, n minutes into the hour; read unless it is one of the unread ones.
const chatItem = (n: number, readAt: number | null) => ({ ...base, id:`ans_${n}`, question:`Question ${n}`, questionSeq:n * 2, answer:`Reply ${n}`, answerSeq:n * 2 + 1, readAt, createdAt:asked + n * minute, answeredAt:asked + n * minute + 1000 });
const chatList = (unread: number[], total = 7) => () => ({ items:Array.from({ length: total }, (_, n) => chatItem(n, unread.includes(n) ? null : 1)).reverse(), nextCursor:null });
const jumpButton = () => document.querySelector('[aria-label="Jump to unread"]') as HTMLElement;
const markedIds = (markRead: ReturnType<typeof vi.fn>) => markRead.mock.calls.flatMap(([input]: any) => input.ids as string[]).sort();
const settle = async (scroller: Element) => { fireEvent.wheel(scroller); await new Promise(r => setTimeout(r, 80)); }; // the reader acts: the hold ends, reads count

it('opens a chat whose first unread message is above the last screen at the newest message, not at the first unread', async () => {
  const layout = stackLayout();
  try {
    const { slot, recipients } = setup({ recipients:[{ ...one, unread:6 }], list: chatList([1, 2, 3, 4, 5, 6]) });
    fireEvent.click(await recipients.findByRole('option')); await slot.findByRole('list', { name:'History' });
    await waitFor(() => expect(layout.top()).toBe(2140 - 500)); // the divider is at 300; the old rule opened there
    expect(document.querySelector('[data-new]')).not.toBeNull();
  } finally { layout.restore(); }
});
it('keeps a short unread tail in view with its New divider, and a chat with nothing unread at the newest without the button', async () => {
  const layout = stackLayout();
  try {
    const { slot, recipients } = setup({ list: chatList([6]) });
    fireEvent.click(await recipients.findByRole('option')); await slot.findByRole('list', { name:'History' });
    await waitFor(() => expect(layout.top()).toBe(2140 - 500)); // the divider (1800) sits in the last screen
    expect(document.querySelector('[data-new]')).not.toBeNull(); expect(jumpButton().className).toContain('invisible');
    cleanup();
    const next = setup({ list: chatList([]) });
    fireEvent.click(await next.recipients.findByRole('option')); await next.slot.findByRole('list', { name:'History' });
    await waitFor(() => expect(layout.top()).toBe(2100 - 500));
    expect(document.querySelector('[data-new]')).toBeNull(); expect(jumpButton().className).toContain('invisible');
  } finally { layout.restore(); }
});
it('offers Jump to unread with the unread count of the contact badge while the first unread is out of sight above, and hides it once it is in view', async () => {
  const layout = stackLayout();
  try {
    const { slot, recipients } = setup({ recipients:[{ ...one, unread:6 }], list: chatList([1, 2, 3, 4, 5, 6]) });
    fireEvent.click(await recipients.findByRole('option')); await slot.findByRole('list', { name:'History' });
    await waitFor(() => expect(jumpButton().className).not.toContain('invisible'));
    expect(jumpButton().textContent).toBe('6 unread'); expect((await recipients.findAllByLabelText('6 unread')).length).toBeGreaterThan(0);
    layout.scroller().scrollTop = 0; fireEvent.scroll(layout.scroller()); // the first unread comes into view
    await waitFor(() => expect(jumpButton().className).toContain('invisible'));
  } finally { layout.restore(); }
});
it('jumps to the first unread at once, marking read only what is in view there and nothing between it and the newest', async () => {
  const layout = stackLayout(), markRead = vi.fn(() => ({ ok:true }));
  try {
    const { slot, recipients } = setup({ recipients:[{ ...one, unread:6 }], list: chatList([1, 2, 3, 4, 5, 6]), rpc:{ markRead } });
    fireEvent.click(await recipients.findByRole('option')); await slot.findByRole('list', { name:'History' });
    await waitFor(() => expect(jumpButton().className).not.toContain('invisible'));
    fireEvent.click(jumpButton()); expect(layout.top()).toBe(300); // set at once: a smooth scroll would pass over, and mark, rows in between
    fireEvent.scroll(layout.scroller()); await new Promise(r => setTimeout(r, 80));
    expect(markedIds(markRead)).toEqual(['ans_1']); // the view holds the New divider and the first unread only
    await waitFor(() => expect(jumpButton().className).toContain('invisible'));
  } finally { layout.restore(); }
});
it('leaves the unread rows above the first screen unread while the chat sits at the newest, and marks the ones in view', async () => {
  const layout = stackLayout(), markRead = vi.fn(() => ({ ok:true }));
  try {
    const { slot, recipients } = setup({ recipients:[{ ...one, unread:6 }], list: chatList([1, 2, 3, 4, 5, 6]), rpc:{ markRead } });
    fireEvent.click(await recipients.findByRole('option')); await slot.findByRole('list', { name:'History' });
    await waitFor(() => expect(layout.top()).toBe(2140 - 500));
    await settle(layout.scroller());
    expect(markedIds(markRead)).toEqual(['ans_5', 'ans_6']); // ans_1 to ans_4 lie above the view: not seen, not read
  } finally { layout.restore(); }
});
it('shows Jump to unread for a chat reopened at its remembered place with unread rows above it', async () => {
  localStorage.setItem('bb-plugin-answers:page:scroll', JSON.stringify({ thr_one: { top:5, depth:1, anchor:'ans_4', offset:0 } }));
  const layout = stackLayout();
  try {
    const { slot, recipients } = setup({ list: chatList([1], 7) });
    fireEvent.click(await recipients.findByRole('option')); await slot.findByRole('list', { name:'History' });
    await waitFor(() => expect(layout.top()).toBe(1240)); // ans_4's row (ans_0, the divider and ans_1 to ans_3 above it) at the top of the view
    await waitFor(() => expect(jumpButton().className).not.toContain('invisible'));
    expect(jumpButton().textContent).toBe('1 unread');
  } finally { layout.restore(); }
});

it('offers Jump to unread for an unread message older than the loaded history, and opens the history there', async () => {
  const old = chatItem(0, null), page = Array.from({ length:3 }, (_, n) => chatItem(n + 1, 1)).reverse();
  const { slot, recipients, list } = setup({ list: input => input.view === 'unread' ? { items:[old], nextCursor:null } : input.anchor ? { items:[old], nextCursor:null, newerCursor:'1|ans_0' } : input.cursor ? { items:[], nextCursor:null } : { items:page, nextCursor:'1|ans_1' } });
  fireEvent.click(await recipients.findByRole('option')); await slot.findByRole('list', { name:'History' });
  await waitFor(() => expect(jumpButton().className).not.toContain('invisible'));
  expect(jumpButton().textContent).toBe('1 unread');
  fireEvent.click(jumpButton());
  await waitFor(() => expect(list).toHaveBeenCalledWith(expect.objectContaining({ anchor:'ans_0' })));
  expect(await slot.findByText('Question 0')).toBeTruthy();
});

it('opens an older unread message at the top of the history window, with the messages after it below', async () => {
  const layout = stackLayout(), item = (n: number) => chatItem(n, n === 2 ? null : 1), desc = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => item(to - i));
  try {
    const { slot, recipients, list } = setup({ recipients:[{ ...one, unread:1 }], list: input => input.view === 'unread' ? { items:[item(2)], nextCursor:null } : input.anchor ? { items:desc(0, 2), nextCursor:null, newerCursor:'2|ans_2' } : input.after ? { items:desc(3, 6), nextCursor:null, newerCursor:'6|ans_6' } : input.cursor ? { items:[], nextCursor:null } : { items:desc(7, 9), nextCursor:'7|ans_7' } });
    fireEvent.click(await recipients.findByRole('option')); await slot.findByRole('list', { name:'History' });
    await waitFor(() => expect(jumpButton().className).not.toContain('invisible'));
    fireEvent.click(jumpButton());
    await waitFor(() => expect(list).toHaveBeenCalledWith(expect.objectContaining({ after:'2|ans_2' })));
    expect(await slot.findByText('Question 6')).toBeTruthy();
    // Rows 0-6 are 300 high: the unread row 2 starts at 600. With nothing below it the view clamped at the bottom and followed Load newer down.
    await waitFor(() => expect(layout.top()).toBe(600));
  } finally { layout.restore(); }
});

it('still opens the history window at the target when loading the rows after it fails', async () => {
  const old = chatItem(0, null), page = Array.from({ length:3 }, (_, n) => chatItem(n + 1, 1)).reverse();
  const { slot, recipients } = setup({ list: input => { if (input.after) throw new Error('offline'); return input.view === 'unread' ? { items:[old], nextCursor:null } : input.anchor ? { items:[old], nextCursor:null, newerCursor:'1|ans_0' } : input.cursor ? { items:[], nextCursor:null } : { items:page, nextCursor:'1|ans_1' }; } });
  fireEvent.click(await recipients.findByRole('option')); await slot.findByRole('list', { name:'History' });
  await waitFor(() => expect(jumpButton().className).not.toContain('invisible'));
  fireEvent.click(jumpButton());
  expect(await slot.findByText('Question 0')).toBeTruthy();
  expect(slot.getByRole('button', { name:'Load newer' })).toBeTruthy();
});
it('takes a jump to the message once Load newer gives it room, in a history window that stops short of the newest', async () => {
  const layout = stackLayout(), item = (n: number) => chatItem(n, n === 2 ? null : 1), desc = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => item(to - i));
  let afters = 0; // the first newer page adds no rows: the jump clamps at the window's end, as a few short messages would
  try {
    const { slot, recipients } = setup({ recipients:[{ ...one, unread:1 }], list: input => input.view === 'unread' ? { items:[item(2)], nextCursor:null } : input.anchor ? { items:desc(0, 2), nextCursor:null, newerCursor:'2|ans_2' } : input.after ? (afters++ ? { items:desc(3, 6), nextCursor:null, newerCursor:null } : { items:[], nextCursor:null, newerCursor:'2|ans_2' }) : input.cursor ? { items:[], nextCursor:null } : { items:desc(7, 9), nextCursor:'7|ans_7' } });
    fireEvent.click(await recipients.findByRole('option')); await slot.findByRole('list', { name:'History' });
    await waitFor(() => expect(jumpButton().className).not.toContain('invisible'));
    fireEvent.click(jumpButton());
    await waitFor(() => expect(layout.top()).toBe(400)); // rows 0-2: the end of the window
    fireEvent.scroll(layout.scroller()); await new Promise(r => setTimeout(r, 50)); // the view notes it sits at the end
    fireEvent.click(await slot.findByRole('button', { name:'Load newer' }));
    expect(await slot.findByText('Question 6')).toBeTruthy();
    await new Promise(r => setTimeout(r, 50));
    expect(layout.top()).toBe(600); // the unread message is at the top, where the jump asked for it
  } finally { layout.restore(); }
});

it('carries Scroll to latest on from an older history window to the current end', async () => {
  const layout = stackLayout(), item = (n: number) => chatItem(n, n === 2 ? null : 1), desc = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => item(to - i));
  try {
    const { slot, recipients } = setup({ recipients:[{ ...one, unread:1 }], list: input => input.view === 'unread' ? { items:[item(2)], nextCursor:null } : input.anchor ? { items:desc(0, 2), nextCursor:null, newerCursor:'2|ans_2' } : input.after ? { items:desc(3, 4), nextCursor:null, newerCursor:'4|ans_4' } : input.cursor ? { items:[], nextCursor:null } : { items:desc(5, 9), nextCursor:'5|ans_5' } });
    fireEvent.click(await recipients.findByRole('option')); await slot.findByRole('list', { name:'History' });
    await waitFor(() => expect(jumpButton().className).not.toContain('invisible'));
    fireEvent.click(jumpButton());
    await waitFor(() => expect(layout.top()).toBe(600));
    const view = layout.scroller(), smooth = vi.fn(); view.scrollTo = smooth as any;
    fireEvent.click(document.querySelector('[aria-label="Scroll to latest"]')!);
    // The newest page replaces the window: the scroll is aimed at its end, not at the window's.
    await waitFor(() => expect(slot.getByText('Question 9')).toBeTruthy());
    await waitFor(() => expect(smooth).toHaveBeenLastCalledWith({ top: view.scrollHeight, behavior:'smooth' }));
    expect(view.querySelector('[data-history-ids="ans_0"]')).toBeNull();
  } finally { layout.restore(); }
});

// A chat kept by Activity is display:none while another is open: a browser reads its scroll offset as 0 and ignores writes then.
// Moving an attached element in the DOM (React does it to a keyed child that changes place) resets the offsets inside it to 0.
// jsdom has no layout: each History row is 300 high and the New divider 40, stacked in DOM order inside a 500 high view.
function keptLayout() {
  const tops = new WeakMap<Element, number>();
  const hidden = (el: Element) => { for (let node: Element | null = el; node; node = node.parentElement) if ((node as HTMLElement).style?.display === 'none') return true; return false; };
  const isView = (el: Element) => el.classList.contains('overflow-auto') && !!el.querySelector('[aria-label=History]');
  const viewOf = (el: Element) => { let node: Element | null = el; while (node && !isView(node)) node = node.parentElement; return node; };
  const list = (view: Element) => view.querySelector('[aria-label=History]')!;
  const offsets = (view: Element) => { const map = new Map<Element, number>(); let y = 0; for (const el of Array.from(list(view).children)) { map.set(el, y); y += el.hasAttribute('data-new') ? 40 : 300; } return { map, total: y }; };
  const rowOf = (el: Element, view: Element) => { let node: Element | null = el; while (node && node.parentElement !== list(view)) node = node.parentElement; return node; };
  const zero = { top:0, bottom:0, left:0, right:0, width:0, height:0 } as DOMRect;
  const reset = (node: Node) => { if (node.isConnected && node instanceof Element) [node, ...Array.from(node.querySelectorAll('.overflow-auto'))].forEach(el => tops.set(el, 0)); };
  const insertBefore = Node.prototype.insertBefore, appendChild = Node.prototype.appendChild;
  Node.prototype.insertBefore = function <T extends Node>(this: Node, node: T, child: Node | null) { reset(node); return insertBefore.call(this, node, child) as T; };
  Node.prototype.appendChild = function <T extends Node>(this: Node, node: T) { reset(node); return appendChild.call(this, node) as T; };
  const spies = [
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) { return hidden(this) ? 0 : 500; }),
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) { return hidden(this) ? 0 : 400; }),
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) { return isView(this) && !hidden(this) ? offsets(this).total : 0; }),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return hidden(this) ? 0 : tops.get(this) ?? 0; }),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { if (!hidden(this)) tops.set(this, Math.max(0, Math.min(value, isView(this) ? offsets(this).total - 500 : 0))); }),
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) { const view = viewOf(this); return view ? offsets(view).map.get(this) ?? 0 : 0; }),
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (!this.isConnected || hidden(this)) return zero;
      const view = viewOf(this); if (!view) return zero;
      if (this === view) return { ...zero, top:0, bottom:500 } as DOMRect;
      const row = rowOf(this, view), off = row ? offsets(view).map.get(row) : undefined; if (!row || off === undefined) return zero;
      const top = off - (tops.get(view) ?? 0), height = row.hasAttribute('data-new') ? 40 : 300;
      return { ...zero, top, bottom: top + height, height } as DOMRect;
    }),
  ];
  // A resize observer that reports like a browser's: once on observe, then whenever the box size changes (display:none reads 0 by 0).
  const watching = new Set<{ callback: () => void; targets: Map<Element, string> }>();
  const size = (el: Element) => el.getAttribute('aria-label') === 'History' ? `${offsets(viewOf(el)!).total}` : `${(el as HTMLElement).clientWidth}x${(el as HTMLElement).clientHeight}`;
  vi.stubGlobal('ResizeObserver', class { entry = { callback: () => this.callback(), targets: new Map<Element, string>() }; constructor(private callback: () => void) { watching.add(this.entry); } observe(el: Element) { this.entry.targets.set(el, '0x0'); } unobserve() {} disconnect() { watching.delete(this.entry); } });
  const frame = setInterval(() => { for (const entry of [...watching]) { let changed = false; for (const [el, last] of entry.targets) { const now = size(el); if (now !== last && el.isConnected) { entry.targets.set(el, now); changed = true; } } if (changed && watching.has(entry)) entry.callback(); } }, 16);
  return { top: (view: Element) => hidden(view) ? NaN : tops.get(view) ?? 0, restore: () => { clearInterval(frame); Node.prototype.insertBefore = insertBefore; Node.prototype.appendChild = appendChild; vi.unstubAllGlobals(); spies.forEach(spy => spy.mockRestore()); } };
}
// Chat A: `rows` answered messages, 300 high each; its list pages by 3 when `paged`, and rows from `unreadFrom` on are unread.
const keptChats = (rows: () => number, paged: boolean, unreadFrom = 6) => (input: any) => {
  if (input.threadId !== 'thr_example_b') {
    const all = Array.from({ length: rows() }, (_, n) => ({ ...chatItem(n, n >= unreadFrom ? null : 1), threadId:'thr_example_a', id:`ans_a${n}` })).reverse(), at = Number(String(input.cursor ?? 0).split('|')[0]), size = paged ? 3 : all.length;
    return { items: all.slice(at, at + size), nextCursor: at + size < all.length ? `${at + size}|ans_a` : null };
  }
  return { items:[{ ...base, id:'ans_b', threadId:'thr_example_b', question:'Question b' }], nextCursor:null };
};
const keptSetup = (list: (input: any) => any) => {
  const people = [{ ...one, threadId:'thr_example_a', threadTitle:'Chat A', unread:0 }, { ...one, threadId:'thr_example_b', threadTitle:'Chat B', unread:0 }], { slot, recipients } = setup({ recipients:people, list });
  return { slot, open: async (name: RegExp, text: string) => { fireEvent.click(await recipients.findByRole('option', { name })); await slot.findByText(text); } };
};
// Chat A read to its newest, or left scrolled up at 400, then B opened: `grows` adds two unread rows to A while it is hidden.
it.each([
  ['read to the bottom, new messages arrive meanwhile', true, true],
  ['left scrolled up, new messages arrive meanwhile', false, true],
  ['left scrolled up, nothing new', false, false],
] as const)('a chat kept hidden while another is open returns to its place: %s', async (_name, atBottom, grows) => {
  const layout = keptLayout();
  try {
    let rows = 6;
    const { slot, open } = keptSetup(keptChats(() => rows, false));
    await open(/Chat A/, 'Question 5');
    const scroller = document.querySelector('[aria-label=History]')!.closest('.overflow-auto') as HTMLElement, history = scroller.querySelector('[aria-label=History]');
    await waitFor(() => expect(layout.top(scroller)).toBe(1300)); // 6 rows of 300 in a 500 view
    fireEvent.wheel(scroller); await new Promise(r => setTimeout(r, 80)); // the reader acts: the open hold ends
    if (!atBottom) { scroller.scrollTop = 400; fireEvent.scroll(scroller); await new Promise(r => requestAnimationFrame(() => r(0))); await new Promise(r => setTimeout(r, 250)); }
    const left = layout.top(scroller);
    await open(/Chat B/, 'Question b');
    expect(layout.top(scroller)).toBeNaN(); // hidden: a browser reads 0
    if (grows) { rows = 8; await slot.behavior.experimental_invalidateRpc(['answers:items']); }
    await open(/Chat A/, 'Question 5');
    if (grows) await waitFor(() => expect(within(scroller).getByText('Question 7')).toBeTruthy());
    await act(async () => { await new Promise(r => setTimeout(r, 100)); });
    expect(scroller.isConnected && scroller.querySelector('[aria-label=History]')).toBe(history); // not remounted
    // Never above where the reader was; a reader at the bottom follows what arrived meanwhile to its end.
    expect(layout.top(scroller)).toBe(atBottom && grows ? 1900 : left);
  } finally { layout.restore(); }
});
it('keeps a chat kept hidden at its place when earlier messages load right after it is shown again', async () => {
  const layout = keptLayout();
  try {
    const { slot, open } = keptSetup(keptChats(() => 9, true, 99));
    await open(/Chat A/, 'Question 8');
    const scroller = document.querySelector('[aria-label=History]')!.closest('.overflow-auto') as HTMLElement;
    await waitFor(() => expect(layout.top(scroller)).toBe(400)); // 3 rows of 300 in a 500 view
    fireEvent.wheel(scroller); await new Promise(r => setTimeout(r, 80));
    scroller.scrollTop = 250; fireEvent.scroll(scroller); await new Promise(r => requestAnimationFrame(() => r(0))); await new Promise(r => setTimeout(r, 250));
    await open(/Chat B/, 'Question b');
    await open(/Chat A/, 'Question 8');
    fireEvent.click(slot.getByRole('button', { name:'Load earlier' })); // as its sentinel does on coming into view
    await waitFor(() => expect(within(scroller).getByText('Question 5')).toBeTruthy());
    await act(async () => { await new Promise(r => setTimeout(r, 100)); });
    expect(layout.top(scroller)).toBe(250 + 900); // the three earlier rows pushed the reader down by their height
  } finally { layout.restore(); }
});
it('keeps a freshly opened chat at its newest while its content keeps growing after the first page arrived', async () => {
  const observers: (() => void)[] = [];
  vi.stubGlobal('ResizeObserver', class { constructor(private callback: () => void) { observers.push(() => this.callback()); } observe() {} disconnect() {} });
  const tops = new WeakMap<Element, number>(); let height = 3000;
  const spies = [
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500),
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400),
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return tops.get(this) ?? 0; }),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { tops.set(this, value); }),
  ];
  try {
    const deliver: ((value: object) => void)[] = [];
    const { slot, recipients } = setup({ list: () => new Promise(r => { deliver.push(r); }) });
    fireEvent.click(await recipients.findByRole('option'));
    await waitFor(() => expect(deliver.length).toBeGreaterThan(0)); // the chat is mounted, its first page still on the way
    await act(async () => { deliver.forEach(release => release({ items:[base], nextCursor:null })); }); await slot.findByRole('list', { name:'History' });
    const scroller = document.querySelector('[aria-label=History]')!.closest('.overflow-auto')!;
    await waitFor(() => expect(tops.get(scroller)).toBe(3000));
    height = 5000; observers.forEach(observe => observe()); // the cards finish rendering below the fold, with no input from the reader
    expect(tops.get(scroller)).toBe(5000);
  } finally { spies.forEach(spy => spy.mockRestore()); vi.unstubAllGlobals(); }
});
it('opens at the newest, and stays there, while the pages of a remembered depth arrive one after another', async () => {
  localStorage.setItem('bb-plugin-answers:page:scroll', JSON.stringify({ thr_example_a: { top:0, depth:3, bottom:true } }));
  const layout = keptLayout();
  try {
    const slow = keptChats(() => 9, true, 99), { slot, open } = keptSetup(input => input.cursor ? new Promise(r => setTimeout(() => r(slow(input)), 120)) : slow(input));
    await open(/Chat A/, 'Question 8');
    const scroller = document.querySelector('[aria-label=History]')!.closest('.overflow-auto') as HTMLElement;
    await waitFor(() => expect(within(scroller).getByText('Question 0')).toBeTruthy(), { timeout: 3000 }); // all three pages are in: 9 rows of 300
    await act(async () => { await new Promise(r => setTimeout(r, 200)); });
    expect(layout.top(scroller)).toBe(9 * 300 - 500);
  } finally { layout.restore(); localStorage.removeItem('bb-plugin-answers:page:scroll'); }
});
it('reads a sub-session opened in bb-chat mode by its own unread replies, and never a child through its parent', async () => {
  const markThreadRead = vi.fn(() => ({ ok: true, batch: null, count: 1 })), subUnread = { thr_example_child: 1 };
  selectContact('thr_example_child'); setup({ props: { bbChat: true }, rpc: { markThreadRead, recipients: () => ({ recipients: [{ ...one, unread: 0 }], subUnread }) } });
  await waitFor(() => expect(markThreadRead).toHaveBeenCalledWith({ threadId: 'thr_example_child' }));
  cleanup(); markThreadRead.mockClear();
  selectContact('thr_one'); setup({ props: { bbChat: true }, rpc: { markThreadRead, recipients: () => ({ recipients: [{ ...one, unread: 0 }], subUnread }) } });
  await new Promise(r => setTimeout(r, 50));
  expect(markThreadRead).not.toHaveBeenCalled();
  selectContact(undefined);
});
describe('a phone keeps its keyboard through taps in the chat', () => {
  let target: Element | null = null;
  beforeEach(() => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)', media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }));
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => target });
  });
  afterEach(() => { vi.unstubAllGlobals(); delete (document as { elementFromPoint?: unknown }).elementFromPoint; });
  // A real tap, as a phone sends it: returns whether touchend was left uncancelled.
  const tap = (el: Element) => { target = el; const at = { identifier: 1, clientX: 5, clientY: 5 }; fireEvent.touchStart(el, { touches: [at], changedTouches: [at] }); return fireEvent.touchEnd(el, { touches: [], changedTouches: [at] }); };
  it('opens a message menu and saves from it with the composer still focused', async () => {
    const setPinned = vi.fn(() => ({ ok: true }));
    const { slot, recipients } = setup({ rpc: { setPinned } }); fireEvent.click(await recipients.findByRole('option'));
    await slot.findByText('Question one');
    const editor = slot.getByRole('textbox', { name:'Send message' }); editor.focus();
    expect(tap(slot.getAllByRole('button', { name:'More' })[0]!)).toBe(false);
    expect(await slot.findByRole('menu')).toBeTruthy(); expect(document.activeElement).toBe(editor);
    expect(tap(slot.getByRole('menuitem', { name:'Save' }))).toBe(false);
    await waitFor(() => expect(setPinned).toHaveBeenCalledOnce()); expect(document.activeElement).toBe(editor);
  });
  it('keeps the composer focused when Change send time opens after a reorder, and its choice still acts by tap', async () => {
    const minute = (n: number) => { const d = new Date(Date.now() + n * 60000); d.setSeconds(0, 0); return d.getTime(); };
    const row = (id: string, sendAt: number) => ({ id, threadId:'thr_one', content:[{ type:'text', text:id, mentions:[] }], updatedAt:7, sendAt, state:'scheduled' });
    const update = vi.fn(() => Promise.resolve({}));
    const { slot, recipients } = setup({ queuedMessages:{ list: () => Promise.resolve([row('a', minute(30)), row('b', minute(33)), row('c', minute(40))]), update } }); fireEvent.click(await recipients.findByRole('option'));
    const editor = slot.getByRole('textbox', { name:'Send message' });
    fireEvent.keyDown(await slot.findByRole('button', { name:'Reorder queued message 3' }), { key:'ArrowUp' });
    const yes = within(await slot.findByRole('dialog', { name:'Change send time' })).getByRole('button', { name:/^Yes/ });
    editor.focus(); await act(async () => {}); expect(document.activeElement).toBe(editor);
    expect(tap(yes)).toBe(false);
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1)); expect(document.activeElement).toBe(editor);
  });
  it('jumps to unread by a tap with the composer still focused', async () => {
    const old = chatItem(0, null), page = Array.from({ length:3 }, (_, n) => chatItem(n + 1, 1)).reverse();
  const { slot, recipients, list } = setup({ list: input => input.view === 'unread' ? { items:[old], nextCursor:null } : input.anchor ? { items:[old], nextCursor:null, newerCursor:'1|ans_0' } : input.cursor ? { items:[], nextCursor:null } : { items:page, nextCursor:'1|ans_1' } });
    fireEvent.click(await recipients.findByRole('option')); await slot.findByRole('list', { name:'History' });
    await waitFor(() => expect(jumpButton().className).not.toContain('invisible'));
    const editor = slot.getByRole('textbox', { name:'Send message' }); editor.focus();
    expect(tap(jumpButton())).toBe(false);
    await waitFor(() => expect(list).toHaveBeenCalledWith(expect.objectContaining({ anchor:'ans_0' }))); expect(document.activeElement).toBe(editor);
  });
  it('lets an editor opened by a tap take the focus, for a sent message and a queued one', async () => {
    const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Queued note', mentions:[] }], updatedAt:7 };
    const { slot, recipients } = setup({ editMessage: vi.fn(async () => ({ ok:true, operationId:'op', requestSequence:9 })), queuedMessages: { list: () => Promise.resolve([row]), experimental_holdForEdit: () => Promise.resolve({}), experimental_releaseEditHold: () => Promise.resolve({}) } }); fireEvent.click(await recipients.findByRole('option'));
    await slot.findByText('Question one');
    slot.getByRole('textbox', { name:'Send message' }).focus();
    expect(tap(await slot.findByRole('button', { name:'Edit queued message 1' }))).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(slot.getByRole('textbox', { name:'Edit queued message' })));
    slot.getByRole('textbox', { name:'Send message' }).focus();
    expect(tap(slot.getAllByRole('button', { name:'Edit message' })[0]!)).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(slot.getByRole('textbox', { name:'Edit message' })));
  });
});

it('describes recovery and shows a held composer send and the core retry', async () => {
  const thread = {id:'thr_one', title:'One', projectId:'pr_one', status:'error', runtimeStatus:'error', activity:{workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false}};
  const now = Date.now();
  let rows: unknown[] = [{
    id:'retry', threadId:'thr_one', updatedAt:now, createdAt:now, sendAt:now + 90_000,
    payload:{kind:'retry', reason:'Rate limited', attempt:2, retryOfTurnRequestId:'req_example'},
    content:[{type:'text', text:'Please continue.', mentions:[], visibility:'agent-only'}],
  }];
  const {slot, recipients, send} = setup({
    sidebarThreads:{threads:[thread], projects:[]},
    queuedMessages:{list:async () => rows},
    send:async () => {
      rows = [...rows, {
        id:'held', threadId:'thr_one', createdAt:now, updatedAt:now, originPluginId:'agent-hub',
        content:[{type:'text', text:'A follow-up', mentions:[]}],
        waitingOn:{kind:'plugin', pluginId:'agent-hub', reason:'Waiting for the thread to recover'},
      }];
      return {ok:true, delivery:'queued'};
    },
  });
  fireEvent.click(await recipients.findByRole('option'));
  expect(await slot.findByText(/Retry failed turn from/)).toBeTruthy();
  expect(slot.getByText(/Rate limited · retrying at .+ · attempt 2/)).toBeTruthy();
  expect(slot.queryByText('Please continue.')).toBeNull();
  const editor = await slot.findByRole('textbox', {name:'Send message'});
  expect(editor.getAttribute('data-placeholder')).toBe('Send a follow-up…');
  change(editor, {target:{value:'A follow-up'}});
  fireEvent.click(slot.getByRole('button', {name:'Send message'}));
  await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({threadId:'thr_one', mode:'queue'})));
  expect(await slot.findByText(/Held by .+ · Waiting for the thread to recover/)).toBeTruthy();
  const held = slot.container.querySelector('[data-queue-row="held"]') as HTMLElement;
  expect(within(held).getByRole('button', {name:/Send queued message \d+ now/})).toBeTruthy();
});

it('moves an immediately admitted error-thread follow-up into chat on the sent receipt', async () => {
  const thread = {id:'thr_one', title:'One', projectId:'pr_one', status:'error', runtimeStatus:'error', activity:{workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false}};
  const {slot, recipients, send} = setup({
    sidebarThreads:{threads:[thread], projects:[]},
    queuedMessages:{list:async () => []},
    send:async () => ({ok:true, delivery:'sent'}),
  });
  fireEvent.click(await recipients.findByRole('option'));
  change(await slot.findByRole('textbox', {name:'Send message'}), {target:{value:'Admitted follow-up'}});
  fireEvent.click(slot.getByRole('button', {name:'Send message'}));
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(await within(await slot.findByLabelText('Sending')).findByText('Admitted follow-up')).toBeTruthy();
  expect(slot.container.querySelector('[data-queue-pending]')).toBeNull();
});

it('does not reintroduce the old row if edit and dispatch occur between queue reads', async () => {
  const old = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Before edit', mentions:[] }], model:'opus', reasoningLevel:'high', serviceTier:'default', permissionMode:'auto', createdAt:1, updatedAt:1 };
  const edited = { ...old, content:[{ type:'text', text:'After edit', mentions:[] }], updatedAt:2 };
  let rows = [old], stamp = 0, delivered = false;
  const { slot, recipients } = setup({
    list: () => ({ items:delivered ? [{ ...base, id:'ans_edited', question:'After edit', questionSeq:9, createdAt:5 }] : [base], nextCursor:null }),
    rpc: { queueStamp: () => ({stamp, outcomes:delivered ? [{kind:'dispatched', id:old.id, at:Date.now(), owner:{createdAt:edited.createdAt, text:'After edit'}}] : []}) },
    queuedMessages: {
      list: async () => rows,
      experimental_holdForEdit: async () => ({leaseMs:120_000}),
      update: async () => edited,
      experimental_releaseEditHold: async () => { rows = []; delivered = true; stamp++; },
    },
  });
  fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', { name:'Edit queued message 1' }));
  change(await slot.findByRole('textbox', { name:'Edit queued message' }), {target:{value:'After edit'}});
  fireEvent.click(slot.getByRole('button', { name:'Confirm queued message edit' }));
  await waitFor(() => expect(delivered).toBe(true));
  await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items', 'answers:queue']); });
  await slot.findByRole('list', {name:'History'}).then(history => within(history).findByText('After edit'));
  expect(slot.container.querySelector('[data-queue-row="q1"]')).toBeNull();
  expect(slot.queryByText('Before edit')).toBeNull();
});

it('uses the edit receipt before releasing the hold and rejects a prior queue snapshot', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{ type:'text', text:'Before edit', mentions:[] }], model:'opus', reasoningLevel:'high', serviceTier:'default', permissionMode:'auto', createdAt:1, updatedAt:1 };
  const edited = { ...row, content:[{ type:'text', text:'After edit', mentions:[] }], updatedAt:2 };
  let stamp = 0;
  let resolveStale!: (rows: typeof row[]) => void;
  let release!: () => void;
  const list = vi.fn(() => stamp ? new Promise<typeof row[]>(resolve => { resolveStale = resolve; }) : Promise.resolve([row]));
  const {slot,recipients} = setup({
    rpc: { queueStamp: () => ({stamp}) },
    queuedMessages: {
      list, experimental_holdForEdit:async () => ({leaseMs:120_000}), update:async () => edited,
      experimental_releaseEditHold:() => new Promise<void>(resolve => { release = resolve; }),
    },
  });
  fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', {name:'Edit queued message 1'}));
  change(await slot.findByRole('textbox', {name:'Edit queued message'}), {target:{value:'After edit'}});
  stamp++;
  await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:queue']); });
  await waitFor(() => expect(resolveStale).toBeTypeOf('function'));
  fireEvent.click(slot.getByRole('button', {name:'Confirm queued message edit'}));
  const card = await slot.findByRole('region', {name:'Queued messages'});
  await within(card).findByText('After edit');
  await act(async () => { resolveStale([row]); });
  expect(within(card).getByText('After edit')).toBeTruthy();
  expect(within(card).queryByText('Before edit')).toBeNull();
  await act(async () => { release(); });
});

it.each([true, false])('hides Delete during the request and restores only a still-present row after uncertainty (%s)', async present => {
  const row = { id:'q1', threadId:'thr_one', content:[{type:'text',text:'Target row',mentions:[]}], createdAt:1, updatedAt:1 };
  const other = { ...row, id:'q2', createdAt:2 };
  let rows = [row, other];
  let rejectDelete!: (error: Error) => void;
  const remove = vi.fn(() => new Promise((_,reject) => { rejectDelete = reject; }));
  const {slot,recipients} = setup({ queuedMessages:{list:async () => rows,delete:remove} });
  fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', {name:'Delete queued message 1'}));
  expect(slot.container.querySelector('[data-queue-row="q1"]')).toBeNull();
  expect(slot.container.querySelector('[data-queue-row="q2"]')).toBeTruthy();
  if (!present) rows = [other];
  await act(async () => { rejectDelete(new Error('Connection closed')); });
  await slot.findByRole('alert').then(alert => expect(alert.textContent).toBe('Connection closed'));
  await waitFor(() => expect(!!slot.container.querySelector('[data-queue-row="q1"]')).toBe(present));
  expect(slot.container.querySelector('[data-queue-row="q2"]')).toBeTruthy();
});

it('keeps a Delete tied to its queue ID when a stale read finishes after switching threads', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{type:'text',text:'Delete this',mentions:[]}], createdAt:1, updatedAt:1 };
  const other = { ...row, threadId:'thr_two', id:'q2', content:[{type:'text',text:'Keep this',mentions:[]}] };
  let stamp = 0;
  let resolveStale!: (rows: typeof row[]) => void;
  let finishDelete!: () => void;
  let deleted = false;
  const list = vi.fn(({threadId}: {threadId:string}) => {
    if (threadId === other.threadId) return Promise.resolve([other]);
    if (deleted) return Promise.resolve([]);
    if (stamp) return new Promise<typeof row[]>(resolve => { resolveStale = resolve; });
    return Promise.resolve([row]);
  });
  const remove = vi.fn(() => new Promise(resolve => { finishDelete = () => { deleted = true; resolve({ok:true}); }; }));
  const {slot,recipients} = setup({ recipients:[one,{...one,threadId:'thr_two',threadTitle:'Two'}], rpc:{queueStamp:() => ({stamp})}, queuedMessages:{list,delete:remove} });
  fireEvent.click(await recipients.findByRole('option', {name:/One/}));
  const removeButton = await slot.findByRole('button', {name:'Delete queued message 1'});
  stamp++;
  await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:queue']); });
  await waitFor(() => expect(resolveStale).toBeTypeOf('function'));
  fireEvent.click(removeButton);
  expect(slot.container.querySelector('[data-queue-row="q1"]')).toBeNull();
  fireEvent.click(recipients.getByRole('option', {name:/Two/}));
  await slot.findByText('Keep this');
  await act(async () => { finishDelete(); resolveStale([row]); });
  expect(remove).toHaveBeenCalledWith({threadId:row.threadId,queuedMessageId:row.id});
  expect(slot.getByText('Keep this')).toBeTruthy();
  fireEvent.click(recipients.getByRole('option', {name:/One/}));
  await waitFor(() => expect(slot.container.querySelector('[data-queue-row="q1"]')).toBeNull());
});

it('leaves the authoritative row alone and releases the hold after an edit conflict', async () => {
  const row = { id:'q1', threadId:'thr_one', content:[{type:'text',text:'Original',mentions:[]}], model:'opus', reasoningLevel:'high', serviceTier:'default', permissionMode:'auto', createdAt:1, updatedAt:1 };
  const release = vi.fn(async () => ({ok:true}));
  const {slot,recipients} = setup({queuedMessages:{
    list:async () => [row], experimental_holdForEdit:async () => ({leaseMs:120_000}), experimental_releaseEditHold:release,
    update:async () => { throw Object.assign(new Error('Queue revision changed'), {status:409}); },
  }});
  fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', {name:'Edit queued message 1'}));
  change(await slot.findByRole('textbox', {name:'Edit queued message'}), {target:{value:'Conflicting edit'}});
  fireEvent.click(slot.getByRole('button', {name:'Confirm queued message edit'}));
  await slot.findByRole('alert').then(alert => expect(alert.textContent).toBe('Queue revision changed'));
  expect(release).toHaveBeenCalledWith({threadId:row.threadId,queuedMessageId:row.id});
  expect(slot.container.querySelector('[data-queue-row="q1"]')?.textContent).toContain('Original');
  expect(slot.queryByText('Conflicting edit')).toBeNull();
});

describe('merging queued messages', () => {
  const threadId = 'thr_one';
  const sendAt = Date.now() + 3_600_000;
  const mention = { start: 0, end: 15, resource: { kind: 'thread', threadId: 'thr_one', label: 'One' } };
  const earlier = {
    id: 'early', threadId, editable: true, initiator: 'user', origin: 'app',
    payload: { kind: 'inline' }, state: 'scheduled', updatedAt: 1, sendAt,
    model: 'first-model', reasoningLevel: 'high', serviceTier: 'default', permissionMode: 'auto',
    content: [{ type: 'text', text: 'First\n\n', mentions: [] }],
  };
  const later = {
    ...earlier, id: 'late', updatedAt: 2, sendAt: sendAt + 60_000, model: 'second-model',
    origin: 'plugin', originPluginId: 'agent-hub',
    content: [{ type: 'text', text: '\n@thread:thr_one second', mentions: [{ ...mention, start: 1, end: 16 }] }],
  };
  async function openQueue(outcome?: 'update-fails' | 'delete-fails' | 'later-changed' | 'hold-expired', more: object[] = [], rpc: object = {}) {
    // Serve rows in storage order, with the schedule rendering the pair in reverse.
    let rows = [later, earlier, ...more] as typeof earlier[];
    const queueList = vi.fn(async () => rows);
    const hold = vi.fn(async () => ({ leaseMs: 120_000 }));
    const release = vi.fn(async () => ({ ok: true }));
    const update = vi.fn(async ({ input }: { input: typeof earlier.content }) => {
      if (outcome === 'update-fails') throw new Error('Queue version changed');
      if (outcome === 'hold-expired') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_001);
      const updated = { ...earlier, content: input, updatedAt: 3 };
      rows = rows.map(row => row.id === earlier.id ? updated : row.id === later.id && outcome === 'later-changed'
        ? { ...later, content: [{ type: 'text', text: 'Concurrent edit', mentions: [] }], updatedAt: 4 }
        : row);
      return updated;
    });
    const remove = vi.fn(async () => {
      if (outcome === 'delete-fails') throw new Error('Delete unavailable');
      rows = rows.filter(row => row.id !== later.id);
      return { ok: true };
    });
    const { slot, recipients } = setup({ rpc, queuedMessages: {
      list: queueList, update, delete: remove, experimental_holdForEdit: hold, experimental_releaseEditHold: release,
    } });
    fireEvent.click(await recipients.findByRole('option'));
    return { slot, queueList, hold, release, update, remove };
  }
  async function merge(slot: Awaited<ReturnType<typeof openQueue>>['slot']) {
    fireEvent.click(await slot.findByRole('button', { name: 'Merge queued message 2' }));
    fireEvent.click(slot.getByRole('button', { name: 'Merge with queued message 1' }));
  }
  const first = { threadId, queuedMessageId: earlier.id };
  const second = { threadId, queuedMessageId: later.id };

  it('merges in schedule order from a later source and only updates the earlier input', async () => {
    const { slot, queueList, hold, release, update, remove } = await openQueue();
    await merge(slot);
    await waitFor(() => expect(release.mock.calls).toEqual([[first], [second]]));
    expect(hold.mock.calls).toEqual([[first], [second]]);
    expect(update).toHaveBeenCalledExactlyOnceWith({
      ...first, expectedUpdatedAt: earlier.updatedAt,
      input: [{ type: 'text', text: 'First\n\n@thread:thr_one second', mentions: [{ ...mention, start: 7, end: 22 }] }],
    });
    expect(remove).toHaveBeenCalledExactlyOnceWith(second);
    const beforeDelete = remove.mock.invocationCallOrder[0]!;
    expect(queueList.mock.invocationCallOrder.some(order => order > update.mock.invocationCallOrder[0]! && order < beforeDelete)).toBe(true);
    await waitFor(() => expect(slot.container.querySelector('[data-queue-row="late"]')).toBeNull());
    expect(slot.container.querySelector('[data-queue-row="early"]')?.textContent).toContain('Scheduled for');
  });

  it.each([
    ['update-fails', 'Queue version changed', 0],
    ['delete-fails', 'The earlier message was updated. The later message could not be removed: Delete unavailable', 1],
    ['hold-expired', 'The earlier message was updated. The later message could not be removed: The hold on the later message expired.', 0],
    ['later-changed', 'The earlier message was updated. The later message could not be removed: The later message changed or left the queue.', 0],
  ] as const)('reports %s and leaves the later row in place', async (outcome, error, attempts) => {
    const { slot, update, remove, release } = await openQueue(outcome);
    await merge(slot);
    expect((await slot.findByRole('alert')).textContent).toBe(error);
    expect(update).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(attempts);
    expect(release.mock.calls).toEqual([[first], [second]]);
    const laterRow = slot.container.querySelector('[data-queue-row="late"]');
    expect(laterRow).toBeTruthy();
    if (outcome === 'later-changed') {
      await waitFor(() => expect(slot.container.querySelector('[data-queue-row="late"]')?.textContent).toContain('Concurrent edit'));
    }
  });

  it('merges capacity-held messages including a quoted reply', async () => {
    const waitingOn = { kind: 'plugin', pluginId: 'concurrency-limit', reason: 'Capacity' };
    let rows = [{ ...earlier, waitingOn, content: [{ type: 'text', text: '> quoted\n\nReply', mentions: [] }] }, { ...later, waitingOn }];
    const hold = vi.fn(async () => ({ leaseMs: 120_000 }));
    const release = vi.fn(async () => ({}));
    const update = vi.fn(async ({ input }: any) => { rows = rows.map(row => row.id === 'early' ? { ...row, content: input, updatedAt: 3 } : row); return rows[0]; });
    const remove = vi.fn(async () => { rows = rows.filter(row => row.id !== 'late'); return {}; });
    const { slot, recipients } = setup({ queuedMessages: { list: async () => rows, experimental_holdForEdit: hold, experimental_releaseEditHold: release, update, delete: remove } });
    fireEvent.click(await recipients.findByRole('option'));
    await merge(slot);
    await waitFor(() => expect(remove).toHaveBeenCalledOnce());
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ expectedUpdatedAt: 1, input: [expect.objectContaining({ text: expect.stringContaining('> quoted\n\nReply') })] }));
    expect(hold).toHaveBeenCalledTimes(2);
  });

  it('reports dispatch during merge and releases acquired holds without deleting', async () => {
    const { slot, hold, release, update, remove } = await openQueue();
    hold.mockRejectedValueOnce(Object.assign(new Error('HTTP 409: already being sent'), { status: 409 }));
    await merge(slot);
    expect((await slot.findByText('Already sent — messages were not merged.')).getAttribute('role')).toBe('status');
    expect(update).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); expect(release).not.toHaveBeenCalled();

    hold.mockResolvedValueOnce({ leaseMs: 120_000 }).mockRejectedValueOnce(Object.assign(new Error('HTTP 409: already being sent'), { status: 409 }));
    await merge(slot);
    expect((await slot.findByText('Already sent — messages were not merged.')).getAttribute('role')).toBe('status');
    expect(release).toHaveBeenCalledExactlyOnceWith(first);
    expect(update).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();

    release.mockClear();
    hold.mockResolvedValue({ leaseMs: 120_000 });
    update.mockRejectedValueOnce(Object.assign(new Error('HTTP 409: already being sent'), { status: 409 }));
    await merge(slot);
    expect((await slot.findByText('Already sent — messages were not merged.')).getAttribute('role')).toBe('status');
    expect(release).toHaveBeenCalledTimes(2);
    expect(remove).not.toHaveBeenCalled();
  });

  it('cannot merge while the inline editor is acquiring a hold', async () => {
    const { slot, hold, release, update, remove } = await openQueue();
    let finishHold!: (value: { leaseMs: number }) => void;
    hold.mockImplementationOnce(() => new Promise(resolve => { finishHold = resolve; }));
    fireEvent.click(await slot.findByRole('button', { name: 'Edit queued message 1' }));
    await merge(slot);
    expect((await slot.findByRole('alert')).textContent).toBe('Finish editing the queued message before merging.');
    expect(hold).toHaveBeenCalledExactlyOnceWith(first);
    expect(update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    await act(async () => finishHold({ leaseMs: 120_000 }));
    await slot.findByRole('textbox', { name: 'Edit queued message' });
    fireEvent.click(slot.getByRole('button', { name: 'Stop editing queued message' }));
    await waitFor(() => expect(release).toHaveBeenCalledExactlyOnceWith(first));
  });

  describe('rows that hold an answer to an agent question', () => {
    const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
    it.each([
      ['a linked row, with no question on any loaded page', { linked: ['late'], replying: false }],
      ['an answer being sent to the thread', { linked: [], replying: true }],
    ])('does not offer to merge for %s', async (_, links) => {
      const { slot } = await openQueue(undefined, [], { queueRowLinks: () => links });
      await slot.findByText('First'); await settle();
      expect(slot.queryByRole('button', { name: /^Merge queued message/ })).toBeNull();
    });
    it('waits for the server to say whether a row holds an answer', async () => {
      let answer!: (links: object) => void;
      const { slot } = await openQueue(undefined, [], { queueRowLinks: () => new Promise(resolve => { answer = resolve; }) });
      await slot.findByText('First'); await settle();
      expect(slot.queryByRole('button', { name: /^Merge queued message/ })).toBeNull();
      await act(async () => answer({ linked: [], replying: false }));
      expect(await slot.findByRole('button', { name: 'Merge queued message 2' })).toBeTruthy();
    });
    it('offers the merge again once a failed send releases the thread, though the queue itself did not change', async () => {
      let links: object = { linked: [], replying: true };
      const { slot } = await openQueue(undefined, [], { queueRowLinks: () => links });
      await slot.findByText('First'); await settle();
      expect(slot.queryByRole('button', { name: /^Merge queued message/ })).toBeNull();
      links = { linked: [], replying: false }; // the send rejected: no queue event, no item change, only the tag the server raises
      await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:queue']); });
      expect(await slot.findByRole('button', { name: 'Merge queued message 2' })).toBeTruthy();
    });
    it.each([
      ['a row linked after the button was offered', { linked: ['late'], replying: false }],
      ['an answer sent after the button was offered', { linked: [], replying: true }],
    ])('stops the merge before any change for %s and releases its holds', async (_, later) => {
      let links: object = { linked: [], replying: false };
      const { slot, update, remove, release } = await openQueue(undefined, [], { queueRowLinks: () => links });
      await slot.findByRole('button', { name: 'Merge queued message 2' });
      links = later;
      await merge(slot);
      expect((await slot.findByRole('alert')).textContent).toBe('A queued message holds an answer to an agent question, so these messages cannot be merged.');
      await waitFor(() => expect(release.mock.calls).toEqual([[first], [second]]));
      expect(update).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    });
  });

  it('keeps ineligible rows out of merge mode and cancels without writing', async () => {
    const excluded = [
      { id: 'attachment', content: [{ type: 'localFile', path: '/test' }] },
      { id: 'plugin', originPluginId: 'other' },
      { id: 'external', senderThreadId: 'thr_other' },
      { id: 'draft', waitingOn: { kind: 'plugin', pluginId: 'agent-hub', reason: 'Draft' } },
      { id: 'retry', payload: { kind: 'retry', reason: 'bb restarted' } },
      { id: 'notice', systemNotice: { kind: 'unlabeled', subject: null } },
      { id: 'claimed', state: 'claimed' },
      { id: 'group-start', groupWithNext: true },
      { id: 'group-end' },
    ].map(fields => ({ ...earlier, sendAt: sendAt + 120_000, ...fields }));
    const { slot, hold, update, remove } = await openQueue(undefined, excluded);
    const source = await slot.findByRole('button', { name: 'Merge queued message 1' });
    expect(slot.getAllByRole('button', { name: /^Merge queued message/ })).toHaveLength(2);
    fireEvent.click(source);
    expect(slot.getAllByRole('button', { name: /^Merge with queued message/ })).toHaveLength(1);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(slot.queryByRole('button', { name: 'Merge with queued message 2' })).toBeNull();
    fireEvent.click(slot.getByRole('button', { name: 'Merge queued message 1' }));
    fireEvent.click(slot.getByRole('button', { name: 'Cancel merge from this message' }));
    fireEvent.click(slot.getByRole('button', { name: 'Merge queued message 1' }));
    fireEvent.click(slot.getByRole('button', { name: 'Cancel' }));
    expect(slot.queryByRole('button', { name: 'Merge with queued message 2' })).toBeNull();
    expect(hold).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('the first Spawn Gate brief', () => {
  const brief = 'Review the neutral launch fixture.';
  const prompt = `demo-spawn v2 card=demo mode=fixture\nagent-admission v1 token=${'0'.repeat(64)}\n\n${brief}`;
  const content = [{ type: 'text', text: prompt, mentions: [] }];
  const thread = { id: 'thr_one', title: 'One', projectId: 'pr_one', parentThreadId: null, archivedAt: null,
    status: 'active', runtimeStatus: 'active', queuedWork: 'none',
    activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: false } };
  const request = { seq: 1, type: 'client/turn/requested', createdAt: 10,
    data: { requestId: 'request_one', originPluginId: 'spawn-gate', input: content } };
  const started = { seq: 22, type: 'turn/started', createdAt: 20, scope: { turnId: 'turn_one' }, data: {} };
  const accepted = { seq: 23, type: 'turn/input/accepted', createdAt: 20, scope: { turnId: 'turn_one' },
    data: { clientRequestId: 'request_one' } };
  const waiting = { ...base, id: 'ans_spawn_update', kind: 'update' as const, status: 'waiting' as const,
    question: prompt, questionSeq: null, requestId: null, turnId: 'turn_one', answer: null, answerSeq: null, answerSource: null,
    trigger: { kind: 'plugin' as const, sourceId: 'spawn-gate', sourceTitle: null }, createdAt: 20, updatedAt: 20 };

  it('shows the brief when the native input is accepted but the history RPC is still delayed', async () => {
    let history: Item[] = [];
    const { slot, recipients } = setup({
      list: () => ({ items: history, nextCursor: null }),
      events: { list: async ({ types }: { types?: string[] }) => types?.includes('client/turn/requested') ? [request] : [accepted, started, request] },
      queuedMessages: { list: async () => [] },
      sidebarThreads: { threads: [thread], projects: [] },
    });
    fireEvent.click(await recipients.findByRole('option'));
    await slot.findByRole('button', { name: /^Thinking(?: · |$)/ });
    expect(await slot.findByText(brief)).toBeTruthy();
    expect(slot.container.textContent).not.toContain('agent-admission');
    expect(slot.container.textContent).not.toContain('demo-spawn');
    history = [waiting];
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items']); });
    await waitFor(() => expect(slot.container.querySelector('[data-history-ids="ans_spawn_update"]')).toBeTruthy());
    expect(slot.getAllByText(brief)).toHaveLength(1);
  });

  it('keeps one clean brief as the queue dispatches the first request before acceptance', async () => {
    const row = { id: 'queued_spawn', threadId: 'thr_one', originPluginId: 'spawn-gate', initiator: 'user',
      content, createdAt: 5, updatedAt: 5, payload: { kind: 'inline' } };
    let rows = [row], requests: (typeof request)[] = [], history: Item[] = [];
    let outcomes: { id: string; kind: 'dispatched'; at: number }[] = [];
    const { slot, recipients } = setup({
      list: () => ({ items: history, nextCursor: null }),
      events: { list: async ({ types }: { types?: string[] }) => types?.includes('client/turn/requested') ? requests : [] },
      queuedMessages: { list: async () => rows },
      rpc: { queueStamp: () => ({ stamp: outcomes.length, outcomes }) },
      sidebarThreads: { threads: [thread], projects: [] },
    });
    fireEvent.click(await recipients.findByRole('option'));
    await slot.findByText('Launch brief');
    expect(within(slot.getByRole('list', { name: 'History' })).getByText(brief)).toBeTruthy();
    expect(slot.getAllByText(brief)).toHaveLength(1);
    expect(slot.getByRole('button', { name: 'Send queued message 1 now' })).toBeTruthy();
    expect(slot.container.textContent).not.toContain('agent-admission');

    // The dispatch notification can beat both the request event and Agent Hub ingestion.
    rows = [];
    outcomes = [{ id: row.id, kind: 'dispatched', at: Date.now() }];
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:queue']); });
    await waitFor(() => expect(slot.queryByText('Launch brief')).toBeNull());
    expect(slot.getAllByText(brief)).toHaveLength(1);
    requests = [request];
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items', 'answers:queue']); });
    expect(slot.getAllByText(brief)).toHaveLength(1);
    history = [waiting];
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items']); });
    await waitFor(() => expect(slot.container.querySelector('[data-history-ids="ans_spawn_update"]')).toBeTruthy());
    expect(slot.getAllByText(brief)).toHaveLength(1);
    expect(slot.container.querySelector('[data-spawn-brief]')).toBeNull();
  });

  it('shows a steered first request before acceptance, then stops observing the native event', async () => {
    let requests: (typeof request)[] = [];
    let complete!: (value: typeof request) => void;
    const wait = vi.fn((_options: { signal: AbortSignal }) => new Promise<typeof request>(resolve => { complete = resolve; }));
    const { slot, recipients } = setup({
      list: () => ({ items: [], nextCursor: null }),
      events: { list: async ({ types }: { types?: string[] }) => types?.includes('client/turn/requested') ? requests : [], wait },
      sidebarThreads: { threads: [thread], projects: [] },
    });
    fireEvent.click(await recipients.findByRole('option'));
    await waitFor(() => expect(wait).toHaveBeenCalledOnce());
    expect(slot.queryByText(brief)).toBeNull();
    requests = [request];
    await act(async () => { complete(request); });
    expect(await slot.findByText(brief)).toBeTruthy();
    expect(wait.mock.calls[0]![0].signal.aborted).toBe(true);
    expect(slot.container.textContent).not.toContain('agent-admission');
  });

  it('keeps waiting after a native timeout while the chat is still visible', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let requests: (typeof request)[] = [];
    let complete!: (value: typeof request) => void;
    const wait = vi.fn<(_options: { signal: AbortSignal }) => Promise<typeof request | null>>()
      .mockImplementationOnce(async () => { now += 30000; return null; })
      .mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    const { slot, recipients } = setup({
      list: () => ({ items: [], nextCursor: null }),
      events: { list: async ({ types }: { types?: string[] }) => types?.includes('client/turn/requested') ? requests : [], wait },
      sidebarThreads: { threads: [thread], projects: [] },
    });
    fireEvent.click(await recipients.findByRole('option'));
    await waitFor(() => expect(wait).toHaveBeenCalledTimes(2));
    requests = [request];
    await act(async () => { complete(request); });
    expect(await slot.findByText(brief)).toBeTruthy();
    expect(wait.mock.calls[1]![0].signal.aborted).toBe(true);
  });

  it('aborts the first-request wait on thread switch and ignores a late result', async () => {
    const two = { ...one, threadId: 'thr_two', threadTitle: 'Two' };
    let complete!: (value: typeof request) => void;
    const wait = vi.fn((_options: { signal: AbortSignal }) => new Promise<typeof request>(resolve => { complete = resolve; }));
    const { slot, recipients } = setup({
      recipients: [one, two],
      list: ({ threadId }: { threadId?: string }) => ({ items: threadId === 'thr_two' ? [{ ...base, threadId: 'thr_two', question: 'Other conversation' }] : [], nextCursor: null }),
      events: { list: async () => [], wait },
      sidebarThreads: { threads: [thread, { ...thread, id: 'thr_two', title: 'Two', status: 'idle', runtimeStatus: 'idle' }], projects: [] },
    });
    fireEvent.click(await recipients.findByRole('option', { name: /One/ }));
    await waitFor(() => expect(wait).toHaveBeenCalledOnce());
    fireEvent.click(recipients.getByRole('option', { name: /Two/ }));
    await slot.findByText('Other conversation');
    expect(wait.mock.calls[0]![0].signal.aborted).toBe(true);
    await act(async () => { complete(request); });
    expect(slot.queryByText(brief)).toBeNull();
  });

  it('removes the provisional brief when its queued launch is cancelled', async () => {
    const row = { id: 'queued_cancel', threadId: 'thr_one', originPluginId: 'spawn-gate', initiator: 'user',
      content, createdAt: 5, updatedAt: 5, payload: { kind: 'inline' } };
    let rows = [row], outcomes: { id: string; kind: 'cancelled'; at: number }[] = [];
    const { slot, recipients } = setup({
      list: () => ({ items: [], nextCursor: null }),
      events: { list: async () => [] },
      queuedMessages: { list: async () => rows },
      rpc: { queueStamp: () => ({ stamp: outcomes.length, outcomes }) },
      sidebarThreads: { threads: [thread], projects: [] },
    });
    fireEvent.click(await recipients.findByRole('option'));
    await slot.findByText('Launch brief');
    rows = [];
    outcomes = [{ id: row.id, kind: 'cancelled', at: Date.now() }];
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:queue']); });
    await waitFor(() => expect(slot.queryByText(brief)).toBeNull());
  });

  it('does not insert a later launch message into an existing chat or expose its headers in the queue', async () => {
    const row = { id: 'queued_later', threadId: 'thr_one', originPluginId: 'spawn-gate', initiator: 'user',
      content, createdAt: 25, updatedAt: 25, payload: { kind: 'inline' } };
    const { slot, recipients } = setup({
      events: { list: async () => [request] },
      queuedMessages: { list: async () => [row] },
      sidebarThreads: { threads: [thread], projects: [] },
    });
    fireEvent.click(await recipients.findByRole('option'));
    await slot.findByText('Question one');
    await slot.findByText(brief);
    expect(within(slot.getByRole('list', { name: 'History' })).queryByText(brief)).toBeNull();
    expect(slot.container.textContent).not.toContain('agent-admission');
    expect(slot.container.textContent).not.toContain('demo-spawn');
  });

});

it('keeps new background turns inline only if the owner was watching when they started', async () => {
  const started = Date.now();
  let now = started, focused = true;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
  const two = { ...one, threadId: 'thr_two', threadTitle: 'Two' };
  const update = (id: string, offset: number): Item => ({
    ...base, id: `ans_${id}`, kind: 'update', question: '', answer: id, asks: false,
    createdAt: started + offset, updatedAt: started + offset, answeredAt: started + offset,
    answerSeq: null, questionSeq: null, turnId: null,
  });
  const first = update('older_first', -2000), second = update('older_second', -1000);
  let rows = [second, first];
  const { slot, recipients } = setup({
    recipients: [one, two],
    list: ({ threadId }: { threadId?: string }) => ({
      items: threadId === two.threadId ? [{ ...base, threadId: two.threadId, question: 'Other chat' }] : rows,
      nextCursor: null,
    }),
  });
  const load = async () => { await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items']); }); };
  const row = (id: string) => slot.getByRole('list', { name: 'History' }).querySelector(`[data-history-ids~="ans_${id}"]`);
  const grouped = (id: string) => !!row(id)?.querySelector('[data-update-group]');
  fireEvent.click(await recipients.findByRole('option', { name: /One/ }));
  await waitFor(() => expect(row('older_first')).toBeTruthy());

  now = started + 100;
  rows = [update('seen_first', 100), ...rows];
  await load();
  await waitFor(() => expect(row('seen_first')).toBeTruthy());
  expect(grouped('older_first')).toBe(true);
  expect(grouped('seen_first')).toBe(false);

  now = started + 200;
  focused = false;
  fireEvent(window, new Event('blur'));
  rows = [update('while_blurred_second', 400), update('while_blurred_first', 300), ...rows];
  now = started + 500;
  focused = true;
  fireEvent(window, new Event('focus'));
  now = started + 600;
  rows = [update('seen_after_focus', 600), ...rows];
  await load();
  await waitFor(() => expect(row('seen_after_focus')).toBeTruthy());
  expect(grouped('while_blurred_first')).toBe(true);
  expect(grouped('while_blurred_second')).toBe(true);
  expect(grouped('seen_after_focus')).toBe(false);

  now = started + 700;
  fireEvent.click(recipients.getByRole('option', { name: /Two/ }));
  await slot.findByText('Other chat');
  rows = [update('other_chat_second', 900), update('other_chat_first', 800), ...rows];
  now = started + 1000;
  fireEvent.click(recipients.getByRole('option', { name: /One/ }));
  now = started + 1100;
  rows = [update('seen_after_return', 1100), ...rows];
  await load();
  await waitFor(() => expect(row('seen_after_return')).toBeTruthy());
  expect(grouped('other_chat_first')).toBe(true);
  expect(grouped('other_chat_second')).toBe(true);
  expect(grouped('seen_first')).toBe(false);
  expect(grouped('seen_after_return')).toBe(false);
});

it('replies to a whole message, replaces and removes the quote, and sends a quote-only message', async () => {
  const { slot, recipients, send } = setup({ send: () => Promise.resolve({ ok:true, delivery:'sent' }) });
  fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('Answer one');
  const replies = slot.getAllByRole('button', { name:'Reply to message' });
  expect(replies.length).toBeGreaterThanOrEqual(2);
  fireEvent.click(replies[0]!);
  expect(await slot.findByRole('button', { name:'Remove quote' })).toBeTruthy();
  fireEvent.click(replies[1]!);
  await waitFor(() => expect(JSON.parse(localStorage.getItem('bb-plugin-answers:page:compose:thr_one') ?? '{}').draft.replyTarget.quote).toBe('Answer one'));
  fireEvent.click(slot.getByRole('button', { name:'Remove quote' }));
  expect(slot.queryByRole('button', { name:'Remove quote' })).toBeNull();
  fireEvent.click(replies[1]!);
  fireEvent.click(slot.getByRole('button', { name:'Send message' }));
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(send.mock.calls[0]![0]).toMatchObject({ threadId:'thr_one', input:[{ type:'text', text:'> Answer one' }] });
});

it('shows Reply on owner, agent, and update rows only, delivers text/steer/pool, and persists across reload', async () => {
  const poolAdd = vi.fn(() => ({ id:'pool_example' }));
  const items = [
    itemSchema.parse({ ...base, id:'ans_update', kind:'update', status:'waiting', question:'[bb message from thread:thr_src]\n\nUpdate text', questionSeq:3, answer:null, answerSeq:null, trigger:{ kind:'agent', sourceId:'thr_src', sourceTitle:'Source' } }),
    itemSchema.parse({ ...base, id:'ans_for_me', kind:'for_me', status:'waiting', question:'Question for me', questionSeq:4, answer:null, answerSeq:null }),
    itemSchema.parse({ ...base, id:'ans_deleted', kind:'mine', question:'Deleted chat', questionSeq:5, answer:'Deleted answer', answerSeq:6, threadDeleted:true }),
  ];
  const { slot, recipients, send } = setup({ list: () => ({ items, total:items.length, hasMore:false }), rpc:{ poolAdd }, send: () => Promise.resolve({ ok:true, delivery:'sent' }) });
  fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('Update text');
  // update row = 1 Reply button (for_me and threadDeleted excluded; owner + agent covered in base test).
  expect(slot.getAllByRole('button', { name:'Reply to message' })).toHaveLength(1);

  // Send with reply text.
  fireEvent.click(slot.getByRole('button', { name:'Reply to message' }));
  change(slot.getByRole('textbox', { name:'Send message' }), { target:{ value:'Follow-up' } });
  fireEvent.click(slot.getByRole('button', { name:'Send message' }));
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(send.mock.calls[0]![0]).toMatchObject({ threadId:'thr_one', input:[{ type:'text', text:'> Update text\n\nFollow-up' }] });

  // Quote-only pool passes itemId, quote, and quoteSeq.
  fireEvent.click(slot.getAllByRole('button', { name:'Reply to message' })[0]!);
  fireEvent.click(slot.getByRole('button', { name:'More send options' }));
  fireEvent.click(slot.getByRole('menuitem', { name:'Add to reply pool' }));
  await waitFor(() => expect(poolAdd).toHaveBeenCalledWith({ threadId:'thr_one', itemId:'ans_update', quote:'Update text', quoteSeq:3, note:'', attachments:[] }));

  // Reload preserves quote-only draft.
  fireEvent.click(slot.getAllByRole('button', { name:'Reply to message' })[0]!);
  await slot.findByRole('button', { name:'Remove quote' });
  slot.unmount();
  const reloaded = setup({ list: () => ({ items, total:items.length, hasMore:false }), send: () => Promise.resolve({ ok:true, delivery:'steered' }) });
  fireEvent.click(await reloaded.recipients.findByRole('option'));
  expect(await reloaded.slot.findByRole('button', { name:'Remove quote' })).toBeTruthy();

  // Steer delivers the formatted quote too.
  fireEvent.click(reloaded.slot.getByRole('button', { name:'More send options' }));
  fireEvent.click(reloaded.slot.getByRole('menuitem', { name:'Steer' }));
  await waitFor(() => expect(reloaded.send).toHaveBeenCalledWith(expect.objectContaining({ threadId:'thr_one', mode:'steer', input:[expect.objectContaining({ type:'text', text:'> Update text' })] })));
});

it('includes whole-message quote in handoff spawn input', async () => {
  const spawn = vi.fn(async () => ({ id:'thr_new_example' }));
  const { slot, recipients } = setup({
    spawn,
    sidebarThreads:{ threads:[{ id:'thr_one', title:'One', displayTitle:'One', projectId:'pr_one', providerId:'provider_example', status:'idle', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false }, environment:{ id:'env_example' } }], projects:[] },
    events:{ list: async () => [{ data:{ execution:{ model:'handoff-current', reasoningLevel:'medium' } } }] },
  });
  fireEvent.click(await recipients.findByRole('option'));
  await slot.findByText('Answer one');
  fireEvent.click(slot.getAllByRole('button', { name:'Reply to message' })[1]!);
  fireEvent.click(await slot.findByRole('button', { name:'handoff-current' }));
  change(slot.getByRole('textbox', { name:'Send message' }), { target:{ value:'Carry on' } });
  fireEvent.click(slot.getByRole('button', { name:'Send message' }));
  await waitFor(() => expect(spawn).toHaveBeenCalledWith(expect.objectContaining({
    input:[expect.objectContaining({ type:'text', text:'Continue from @thread:thr_one\n\n> Answer one\n\nCarry on' })],
  })));
});

it('keeps the top offset of a message in view unchanged when new content arrives while scrolled up 5px, and follows at exact bottom', async () => {
  const observers: (() => void)[] = [];
  vi.stubGlobal('ResizeObserver', class { constructor(private callback: () => void) { observers.push(() => this.callback()); } observe() {} disconnect() {} });
  const tops = new WeakMap<Element, number>();
  let totalHeight = 2000;
  let items: any[] = [{ ...base, id: 'ans_two', question: 'Second', answer: 'Answer two', readAt: 1, createdAt: 2, answeredAt: 2 }, { ...base, readAt: 1 }];
  const spies = [
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500),
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400),
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => totalHeight),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return tops.get(this) ?? 0; }),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { tops.set(this, Math.min(value, totalHeight - 500)); }), // a browser clamps
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const row = this.dataset.historyIds, scrolled = row ? (tops.get(this.closest('.overflow-auto')!) ?? 0) - 1500 : 0; // rows move with the scroll
      const top = (row === 'ans_two' ? 120 : 0) - scrolled;
      return { top, bottom: row === 'ans_two' ? top + 100 : 500 - scrolled, left: 0, right: 400, width: 400, height: 100 } as DOMRect;
    }),
  ];
  try {
    const { slot, recipients } = setup({ list: () => ({ items, nextCursor: null }) });
    fireEvent.click(await recipients.findByRole('option'));
    await slot.findByText('Answer two');
    const view = document.querySelector('[aria-label=History]')!.closest('.overflow-auto') as HTMLElement;
    const anchor = () => document.querySelector('[data-history-ids="ans_two"]')!.getBoundingClientRect().top - view.getBoundingClientRect().top;
    // Scrolled up 5px from bottom (2000 - 500 - 5 = 1495): new content arrives below, offset does not change.
    fireEvent.wheel(view);
    tops.set(view, 1495);
    fireEvent.scroll(view);
    await new Promise(resolve => setTimeout(resolve, 30));
    const beforeOffset = anchor();
    items = [{ ...base, id: 'ans_three', question: 'Third', answer: 'Answer three', readAt: 1, createdAt: 3, answeredAt: 3 }, ...items];
    totalHeight = 2150;
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items']); });
    await slot.findByText('Answer three');
    act(() => observers.forEach(run => run()));
    expect(tops.get(view)).toBe(1495);
    expect(anchor()).toBe(beforeOffset);

    // At the exact bottom (2150 - 500 = 1650): new content arrives, view follows to 2300 - 500 = 1800.
    tops.set(view, 1650);
    fireEvent.scroll(view);
    await new Promise(resolve => setTimeout(resolve, 30));
    items = [{ ...base, id: 'ans_four', question: 'Fourth', answer: 'Answer four', readAt: 1, createdAt: 4, answeredAt: 4 }, ...items];
    totalHeight = 2300;
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items']); });
    await slot.findByText('Answer four');
    act(() => observers.forEach(run => run()));
    expect(tops.get(view)).toBe(1800);
  } finally { spies.forEach(spy => spy.mockRestore()); vi.unstubAllGlobals(); }
});

it('keeps Background updates open and the grouped message offset unchanged when regrouped in view', async () => {
  const observers: (() => void)[] = [];
  vi.stubGlobal('ResizeObserver', class { constructor(private callback: () => void) { observers.push(() => this.callback()); } observe() {} disconnect() {} });
  const tops = new WeakMap<Element, number>();
  let headerAdded = false;
  let items: any[] = [
    { ...base, id: 'upd_one', kind: 'update', question: '', questionSeq: null, answer: 'First update', answerSeq: null, answerSource: null, readAt: 1, createdAt: 2, updatedAt: 2 },
    { ...base, readAt: 1, createdAt: 1, updatedAt: 1 },
  ];
  const spies = [
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500),
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400),
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2000),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return tops.get(this) ?? 0; }),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { tops.set(this, value); }),
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const scroll = tops.get(document.querySelector('[aria-label=History]')?.closest('.overflow-auto')!) ?? 0;
      if (this.classList?.contains('overflow-auto')) return { top: 0, bottom: 500, left: 0, right: 400, width: 400, height: 500 } as DOMRect;
      if (this.dataset.itemId === 'upd_one' || this.dataset.historyIds === 'upd_one') {
        const top = 100 + (headerAdded ? 48 : 0) - scroll;
        return { top, bottom: top + 80, left: 0, right: 400, width: 400, height: 80 } as DOMRect;
      }
      if (this.dataset.historyIds?.includes('upd_one')) {
        const top = 100 - scroll;
        return { top, bottom: top + 200, left: 0, right: 400, width: 400, height: 200 } as DOMRect;
      }
      return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 } as DOMRect;
    }),
  ];
  try {
    const { slot, recipients } = setup({ list: () => ({ items, nextCursor: null }) });
    fireEvent.click(await recipients.findByRole('option'));
    await slot.findByText('First update');
    const view = document.querySelector('[aria-label=History]')!.closest('.overflow-auto') as HTMLElement;
    fireEvent.wheel(view);
    tops.set(view, 0);
    fireEvent.scroll(view);
    await new Promise(resolve => setTimeout(resolve, 30));
    const beforeOffset = document.querySelector('[data-item-id="upd_one"]')!.getBoundingClientRect().top - view.getBoundingClientRect().top;

    // New updates arrive, folding upd_one and upd_two into a Background updates group with a 48px header above it.
    headerAdded = true;
    items = [
      { ...base, id: 'upd_three', kind: 'update', question: '', questionSeq: null, answer: 'Third update', answerSeq: null, answerSource: null, readAt: 1, createdAt: 4, updatedAt: 4 },
      { ...base, id: 'upd_two', kind: 'update', question: '', questionSeq: null, answer: 'Second update', answerSeq: null, answerSource: null, readAt: 1, createdAt: 3, updatedAt: 3 },
      ...items,
    ];
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items']); });
    const toggle = await slot.findByRole('button', { name: '2 background updates' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    act(() => observers.forEach(run => run()));
    const afterOffset = document.querySelector('[data-item-id="upd_one"]')!.getBoundingClientRect().top - view.getBoundingClientRect().top;
    expect(afterOffset).toBe(beforeOffset);
  } finally { spies.forEach(spy => spy.mockRestore()); vi.unstubAllGlobals(); localStorage.removeItem('bb-plugin-answers:open-groups'); }
});

it('keeps an open Background updates group open and the anchored card inside it unchanged when the card below folds into the group', async () => {
  const observers: (() => void)[] = [];
  vi.stubGlobal('ResizeObserver', class { constructor(private callback: () => void) { observers.push(() => this.callback()); } observe() {} disconnect() {} });
  const tops = new WeakMap<Element, number>();
  localStorage.setItem('bb-plugin-answers:open-groups', JSON.stringify(['upd_one']));
  let items: any[] = [
    { ...base, id: 'upd_three', kind: 'update', question: '', questionSeq: null, answer: 'Third update', answerSeq: null, answerSource: null, readAt: 1, createdAt: 3, updatedAt: 3 },
    { ...base, id: 'upd_two', kind: 'update', question: '', questionSeq: null, answer: 'Second update', answerSeq: null, answerSource: null, readAt: 1, createdAt: 2, updatedAt: 2 },
    { ...base, id: 'upd_one', kind: 'update', question: '', questionSeq: null, answer: 'First update', answerSeq: null, answerSource: null, readAt: 1, createdAt: 1, updatedAt: 1 },
  ];
  const spies = [
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800),
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400),
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2500),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return tops.get(this) ?? 0; }),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { tops.set(this, value); }),
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const scroll = tops.get(document.querySelector('[aria-label=History]')?.closest('.overflow-auto')!) ?? 0;
      if (this.classList?.contains('overflow-auto')) return { top: 0, bottom: 800, left: 0, right: 400, width: 400, height: 800 } as DOMRect;
      if (this.dataset.itemId === 'upd_one') { const top = -1000 + (1695 - scroll); return { top, bottom: top + 500, left: 0, right: 400, width: 400, height: 500 } as DOMRect; }
      if (this.dataset.itemId === 'upd_two') { const top = -763 + (1695 - scroll); return { top, bottom: top + 963, left: 0, right: 400, width: 400, height: 963 } as DOMRect; }
      if (this.dataset.historyIds?.includes('upd_one')) { const top = -1048 + (1695 - scroll); return { top, bottom: top + 1248, left: 0, right: 400, width: 400, height: 1248 } as DOMRect; }
      return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 } as DOMRect;
    }),
  ];
  try {
    const { slot, recipients } = setup({ list: () => ({ items, nextCursor: null }) });
    fireEvent.click(await recipients.findByRole('option'));
    const toggle = await slot.findByRole('button', { name: '2 background updates' });
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const view = document.querySelector('[aria-label=History]')!.closest('.overflow-auto') as HTMLElement;
    fireEvent.wheel(view);
    tops.set(view, 1695); // 2500 - 800 - 5 = 1695 (5px above bottom)
    fireEvent.scroll(view);
    await new Promise(resolve => setTimeout(resolve, 30));
    const beforeOffset = document.querySelector('[data-item-id="upd_two"]')!.getBoundingClientRect().top - view.getBoundingClientRect().top;
    expect(beforeOffset).toBe(-763);

    // Fourth update arrives, folding upd_three into the open group while upd_two is the top visible card.
    items = [
      { ...base, id: 'upd_four', kind: 'update', question: '', questionSeq: null, answer: 'Fourth update', answerSeq: null, answerSource: null, readAt: 1, createdAt: 4, updatedAt: 4 },
      ...items,
    ];
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items']); });
    const nextToggle = await slot.findByRole('button', { name: '3 background updates' });
    expect(nextToggle.getAttribute('aria-expanded')).toBe('true');
    act(() => observers.forEach(run => run()));
    const afterOffset = document.querySelector('[data-item-id="upd_two"]')!.getBoundingClientRect().top - view.getBoundingClientRect().top;
    expect(afterOffset).toBe(beforeOffset);
    expect(tops.get(view)).toBe(1695);
  } finally { spies.forEach(spy => spy.mockRestore()); vi.unstubAllGlobals(); localStorage.removeItem('bb-plugin-answers:open-groups'); }
});

it('cancels deferred restore.current when the reader scrolls during initial multi-page load', async () => {
  localStorage.setItem('bb-plugin-answers:page:scroll', JSON.stringify({ thr_one: { top: 203, depth: 2 } }));
  selectContact('thr_one');
  const tops = new WeakMap<Element, number>();
  let totalHeight = 1000;
  let page2Ready = false;
  const page1 = { items: [{ ...base, id: 'ans_p1', question: 'Page 1 Q', questionSeq: 3, answer: 'Page 1 A', answerSeq: 4, readAt: 1, createdAt: 2, answeredAt: 2 }], nextCursor: '1|ans_p1' };
  const page2 = { items: [{ ...base, id: 'ans_p2', question: 'Page 2 Q', questionSeq: 1, answer: 'Page 2 A', answerSeq: 2, readAt: 1, createdAt: 1, answeredAt: 1 }], nextCursor: null };
  let resolvePage2!: (value: typeof page2) => void;
  const spies = [
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500),
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => totalHeight),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return tops.get(this) ?? 0; }),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { tops.set(this, value); }),
    // The first page's row, 500px lower in the content once the older page is above it.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const id = this.dataset.historyIds, top = id ? (id === 'ans_p1' ? totalHeight - 1000 : 0) - (tops.get(this.closest('.overflow-auto')!) ?? 0) + 500 : 0;
      return { top, bottom: id ? top + 100 : 0, left:0, right:0, width:0, height:0 } as DOMRect;
    }),
  ];
  try {
    const { slot } = setup({
      list: (input: any) => input.cursor === '1|ans_p1' ? new Promise(resolve => { resolvePage2 = resolve; }) : page1,
    });
    await slot.findByText('Page 1 A');
    await waitFor(() => expect(resolvePage2).toBeTypeOf('function'));
    const view = document.querySelector('[aria-label=History]')!.closest('.overflow-auto') as HTMLElement;
    // Reader scrolls manually while page 2 is still loading.
    fireEvent.wheel(view);
    tops.set(view, 465);
    fireEvent.scroll(view);
    await new Promise(resolve => setTimeout(resolve, 30));

    // Page 2 arrives and prepends 500px above; deferred restore (top: 203) must not override the reader's scroll.
    totalHeight = 1500;
    await act(async () => { resolvePage2(page2); });
    await slot.findByText('Page 2 A');
    expect(tops.get(view)).toBe(965);
  } finally { selectContact(undefined); spies.forEach(spy => spy.mockRestore()); localStorage.removeItem('bb-plugin-answers:page:scroll'); }
});

it.each([[true, 'Not a question'], [false, 'Won’t reply']])('preserves a draft across two inboxes when closing a question (%s)', async (chatAsked, label) => {
  const question = { ...base, id:'ans_open', kind:'for_me' as const, status:'open' as const, question:'Choose?', answer:null, answerSeq:null, options:['Yes'], chatAsked };
  let open = true;
  localStorage.setItem('bb-plugin-answers:page:compose', JSON.stringify({ thr_one: { text:'', files:[{ type:'localFile', path:'/example.txt', name:'example.txt' }] } }));
  const options = { recipients:[one, { ...one, threadId:'thr_two', threadTitle:'Two' }], list: (input: any) => ({ items: input.view === 'for_me' ? (open ? [question] : []) : [base], nextCursor:null }), rpc:{ setDismissed: () => { open = false; return { ok:true }; } } };
  const first = setup(options), second = setup(options);
  fireEvent.click(await first.recipients.findByRole('option', { name:/One/ }));
  const editor = await within(first.slot.container).findByRole('textbox', { name:'Send message' });
  await within(second.slot.container).findByRole('textbox', { name:'Send message' });
  change(editor, { target:{ value:'Keep this draft' } });
  fireEvent.click(await within(second.slot.container).findByRole('button', { name:label }));
  await second.slot.experimental_invalidateRpc(['answers:items', 'answers:recipients']);
  await first.slot.experimental_invalidateRpc(['answers:items', 'answers:recipients']);
  fireEvent.click(first.recipients.getByRole('option', { name:/Two/ }));
  fireEvent.click(first.recipients.getByRole('option', { name:/One/ }));
  expect((await within(first.slot.container).findByRole('textbox', { name:'Send message' })).textContent).toBe('Keep this draft');
  first.slot.unmount();
  second.slot.unmount();
  const again = setup(options);
  fireEvent.click(await again.recipients.findByRole('option', { name:/One/ }));
  expect((await again.slot.findByRole('textbox', { name:'Send message' })).textContent).toBe('Keep this draft');
  expect(JSON.parse(localStorage.getItem('bb-plugin-answers:page:compose:thr_one')!).draft.files).toEqual([{ type:'localFile', path:'/example.txt', name:'example.txt' }]);
});

it('keeps the newest draft when two inboxes edit the same thread', async () => {
  const first = setup(), second = setup();
  fireEvent.click(await first.recipients.findByRole('option'));
  const editor1 = await within(first.slot.container).findByRole('textbox', { name:'Send message' });
  const editor2 = await within(second.slot.container).findByRole('textbox', { name:'Send message' });
  change(editor1, { target:{ value:'First edit' } });
  await waitFor(() => expect(editor2.textContent).toBe('First edit'));
  change(editor2, { target:{ value:'Newer edit' } });
  await waitFor(() => expect(editor1.textContent).toBe('Newer edit'));
  first.slot.unmount(); second.slot.unmount();
  const again = setup();
  fireEvent.click(await again.recipients.findByRole('option'));
  expect((await again.slot.findByRole('textbox', { name:'Send message' })).textContent).toBe('Newer edit');
});

it('restores a failed send after an unrelated draft event', async () => {
  let reject!: (e: Error) => void;
  const first = setup({ send: () => new Promise((_, no) => { reject = no; }) });
  fireEvent.click(await first.recipients.findByRole('option'));
  const editor = await first.slot.findByRole('textbox', { name:'Send message' });
  change(editor, { target:{ value:'Unsent message' } });
  fireEvent.click(first.slot.getByRole('button', { name:'Send message' }));
  await waitFor(() => expect(first.send).toHaveBeenCalled());
  localStorage.setItem('bb-plugin-answers:page:compose', JSON.stringify({ thr_other:{ text:'Other', files:[] } }));
  window.dispatchEvent(new Event('answers:drafts'));
  await act(async () => reject(new Error('Offline')));
  expect(editor.textContent).toBe('Unsent message');
});

it('does not clear a newer draft when a pending pool add finishes after unmount', async () => {
  let resolve!: (value: {id:string}) => void;
  const first = setup({ rpc:{ poolAdd: () => new Promise(done => { resolve = done; }) } }), second = setup();
  fireEvent.click(await first.recipients.findByRole('option'));
  const editor1 = await within(first.slot.container).findByRole('textbox', { name:'Send message' });
  const editor2 = await within(second.slot.container).findByRole('textbox', { name:'Send message' });
  change(editor1, { target:{ value:'Pool message' } });
  fireEvent.click(within(first.slot.container).getByRole('button', { name:'More send options' }));
  fireEvent.click(within(first.slot.container).getByRole('menuitem', { name:'Add to reply pool' }));
  await waitFor(() => expect(resolve).toBeDefined());
  first.slot.unmount();
  change(editor2, { target:{ value:'Newer message' } });
  await act(async () => resolve({ id:'pool_example' }));
  expect(editor2.textContent).toBe('Newer message');
  second.slot.unmount();
  const again = setup(); fireEvent.click(await again.recipients.findByRole('option'));
  expect((await again.slot.findByRole('textbox', { name:'Send message' })).textContent).toBe('Newer message');
});

it('does not replace a newer draft when prompt history resolves late', async () => {
  let resolve!: (rows: any[]) => void;
  const first = setup({ promptHistory: () => new Promise(done => { resolve = done; }) }), second = setup();
  fireEvent.click(await first.recipients.findByRole('option'));
  const editor1 = await within(first.slot.container).findByRole('textbox', { name:'Send message' });
  const editor2 = await within(second.slot.container).findByRole('textbox', { name:'Send message' });
  editor1.focus(); fireEvent.keyDown(editor1, { key:'ArrowUp' });
  await waitFor(() => expect(resolve).toBeDefined());
  change(editor2, { target:{ value:'Newer draft' } });
  await act(async () => resolve([{ id:'prompt_example', createdAt:1, input:[{ type:'text', text:'Old history', mentions:[] }] }]));
  expect(editor1.textContent).toBe('Newer draft');
});

it('does not restore sent text when an attachment is removed before a storage event', async () => {
  localStorage.setItem('bb-plugin-answers:page:compose', JSON.stringify({ thr_one:{ text:'Already sent', files:[{ type:'localFile', path:'/example.txt', name:'example.txt' }] } }));
  const { slot, recipients } = setup(); fireEvent.click(await recipients.findByRole('option'));
  const editor = await slot.findByRole('textbox', { name:'Send message' });
  expect(editor.textContent).toBe('Already sent');
  const key = 'bb-plugin-answers:page:compose:thr_one';
  const before = localStorage.getItem(key);
  const cleared = JSON.stringify({ draft:{ text:'', files:[] }, rev:'sent', updatedAt:Date.now() });
  localStorage.setItem(key, cleared);
  fireEvent.click(slot.getByRole('button', { name:'Remove example.txt' }));
  act(() => window.dispatchEvent(new StorageEvent('storage', { key, oldValue:before, newValue:cleared })));
  expect(editor.textContent).toBe('');
  expect(JSON.parse(localStorage.getItem(key)!).draft.text).toBe('');
});

it('keeps the user’s edit in a composer before a delayed storage event', async () => {
  const { slot, recipients } = setup(); fireEvent.click(await recipients.findByRole('option'));
  const editor = await slot.findByRole('textbox', { name:'Send message' });
  change(editor, { target:{ value:'Sent text' } });
  const key = 'bb-plugin-answers:page:compose:thr_one';
  localStorage.setItem(key, JSON.stringify({ draft:{ text:'', files:[] }, rev:'sent', updatedAt:Date.now() }));
  change(editor, { target:{ value:'Sent text again' } });
  await waitFor(() => expect(editor.textContent).toBe('Sent text again'));
  expect(JSON.parse(localStorage.getItem(key)!).draft.text).toBe('Sent text again');
});

it('restores a failed send after the inbox unmounts and keeps a newer draft', async () => {
  let reject!: (e: Error) => void;
  const first = setup({ send: () => new Promise((_, no) => { reject = no; }) }), second = setup();
  fireEvent.click(await first.recipients.findByRole('option'));
  const a = await within(first.slot.container).findByRole('textbox', { name:'Send message' });
  const b = await within(second.slot.container).findByRole('textbox', { name:'Send message' });
  change(a, { target:{ value:'Failed message' } });
  fireEvent.click(within(first.slot.container).getByRole('button', { name:'Send message' }));
  await waitFor(() => expect(first.send).toHaveBeenCalled());
  first.slot.unmount(); change(b, { target:{ value:'New draft' } });
  await act(async () => reject(new Error('Offline')));
  expect(b.textContent).toBe('New draft\n\nFailed message');
});
it('clears a pooled draft after the inbox unmounts', async () => {
  let resolve!: (value: {id:string}) => void;
  const first = setup({ rpc:{ poolAdd: () => new Promise(done => { resolve = done; }) } }), second = setup();
  fireEvent.click(await first.recipients.findByRole('option'));
  const a = await within(first.slot.container).findByRole('textbox', { name:'Send message' });
  const b = await within(second.slot.container).findByRole('textbox', { name:'Send message' });
  change(a, { target:{ value:'Pool message' } });
  fireEvent.click(within(first.slot.container).getByRole('button', { name:'More send options' }));
  fireEvent.click(within(first.slot.container).getByRole('menuitem', { name:'Add to reply pool' }));
  await waitFor(() => expect(resolve).toBeDefined()); first.slot.unmount();
  await act(async () => resolve({ id:'pool_example' }));
  expect(b.textContent).toBe('');
});
it('restores a failed send after a permission-only change', async () => {
  let reject!: (e: Error) => void;
  const first = setup({ send: () => new Promise((_, no) => { reject = no; }) });
  fireEvent.click(await first.recipients.findByRole('option'));
  const editor = await first.slot.findByRole('textbox', { name:'Send message' });
  change(editor, { target:{ value:'Failed message' } });
  fireEvent.click(first.slot.getByRole('button', { name:'Send message' }));
  await waitFor(() => expect(first.send).toHaveBeenCalled());
  const key = 'bb-plugin-answers:page:compose:thr_one', value = JSON.parse(localStorage.getItem(key)!);
  value.draft.permissionMode = 'full'; value.rev++;
  localStorage.setItem(key, JSON.stringify(value));
  act(() => window.dispatchEvent(new StorageEvent('storage', { key, newValue:JSON.stringify(value) })));
  await act(async () => reject(new Error('Offline')));
  expect(editor.textContent).toBe('Failed message');
  expect(JSON.parse(localStorage.getItem(key)!).draft.permissionMode).toBe('full');
});
it('honours a deletion in a stale composer', async () => {
  const { slot, recipients } = setup(); fireEvent.click(await recipients.findByRole('option'));
  const editor = await slot.findByRole('textbox', { name:'Send message' });
  change(editor, { target:{ value:'Old draft' } });
  const key = 'bb-plugin-answers:page:compose:thr_one';
  localStorage.setItem(key, JSON.stringify({ draft:{ text:'Other draft', files:[] }, rev:2, updatedAt:Date.now() }));
  change(editor, { target:{ value:'' } });
  expect(editor.textContent).toBe('');
  expect(JSON.parse(localStorage.getItem(key)!).draft.text).toBe('');
});
it('recalls history after a settings-only draft change', async () => {
  let resolve!: (rows:any[]) => void;
  const { slot, recipients } = setup({ promptHistory: () => new Promise(done => { resolve = done; }) });
  fireEvent.click(await recipients.findByRole('option'));
  const editor = await slot.findByRole('textbox', { name:'Send message' });
  editor.focus(); fireEvent.keyDown(editor, { key:'ArrowUp' }); await waitFor(() => expect(resolve).toBeDefined());
  const key = 'bb-plugin-answers:page:compose:thr_one';
  localStorage.setItem(key, JSON.stringify({ draft:{ text:'', files:[], permissionMode:'full' }, rev:1, updatedAt:Date.now() }));
  await act(async () => resolve([{ id:'prompt_example', createdAt:1, input:[{ type:'text', text:'History', mentions:[] }] }]));
  expect(editor.textContent).toBe('History');
  expect(JSON.parse(localStorage.getItem(key)!).draft.permissionMode).toBe('full');
});
it('does not clear a draft that changes between the send read and write', async () => {
  let resolve!: (value: {ok:true; delivery:'sent'}) => void;
  const { slot, recipients, send } = setup({ send: () => new Promise(done => { resolve = done; }) });
  fireEvent.click(await recipients.findByRole('option'));
  const editor = await slot.findByRole('textbox', { name:'Send message' });
  change(editor, { target:{ value:'Original' } });
  const key = 'bb-plugin-answers:page:compose:thr_one', originalGet = Storage.prototype.getItem, originalSet = Storage.prototype.setItem;
  let changed = false;
  const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function(this: Storage, name) {
    const result = originalGet.call(this, name);
    if (name === key && !changed) {
      changed = true;
      originalSet.call(this, key, JSON.stringify({ draft:{ text:'Newer', files:[] }, rev:99, updatedAt:Date.now() }));
    }
    return result;
  });
  try { fireEvent.click(slot.getByRole('button', { name:'Send message' })); } finally { spy.mockRestore(); }
  await waitFor(() => expect(send).toHaveBeenCalled());
  expect(JSON.parse(localStorage.getItem(key)!).draft.text).toBe('Newer');
  await act(async () => resolve({ ok:true, delivery:'sent' }));
  expect(JSON.parse(localStorage.getItem(key)!).draft.text).toBe('Newer');
});

it('returns the source chat to normal sending after a successful handoff', async () => {
  const spawn = vi.fn(async () => ({ id:'thr_new_example' }));
  const { slot, recipients, send } = setup({ spawn, sidebarThreads:{ threads:[{ id:'thr_one', title:'One', displayTitle:'One', projectId:'pr_one', providerId:'provider_example', status:'idle', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false }, environment:{ id:'env_example' } }], projects:[] }, events:{ list:async () => [{ data:{ execution:{ model:'handoff-current', reasoningLevel:'medium' } } }] } });
  fireEvent.click(await recipients.findByRole('option'));
  fireEvent.click(await slot.findByRole('button', { name:'handoff-current' }));
  change(slot.getByRole('textbox', { name:'Send message' }), { target:{ value:'Continue' } });
  fireEvent.click(slot.getByRole('button', { name:'Send message' }));
  await waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(localStorage.getItem('bb-plugin-answers:page:selected')).toContain('thr_new_example'));
  act(() => selectContact('thr_one'));
  const editor = await slot.findByRole('textbox', { name:'Send message' });
  change(editor, { target:{ value:'Follow up' } });
  fireEvent.click(slot.getByRole('button', { name:'Send message' }));
  await waitFor(() => expect(send).toHaveBeenCalled());
  expect(spawn).toHaveBeenCalledTimes(1);
});

const waitingThread = { id:'thr_one', title:'One', projectId:'pr_one', parentThreadId:null, parentNotifications:'all', archivedAt:null, pinnedAt:null, sectionId:null, isUnread:false, status:'active', runtimeStatus:'active', queuedWork:'none', hasPendingInteraction:false, indicator:'runtime', activity:{ workflows:0, backgroundAgents:0, backgroundCommands:0, planMode:false } };
async function openWaiting(options: { thread?: object; rpc?: object; item?: object; interactions?: object; card?: Item } = {}) {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const at = Date.now();
  const item = options.item ?? { type:'commandExecution', command:'slots-run --job check -- npm test' };
  const events = { list: async () => [{ type:'item/started', createdAt:at, data:{ item:{ id:'item_one', ...item } } }] };
  const rendered = setup({ sidebarThreads:{ threads:[{ ...waitingThread, ...options.thread }], projects:[] }, rpc:options.rpc, events, ...(options.card ? { list: () => ({ items:[options.card!], nextCursor:null }) } : {}), ...(options.interactions ? { interactions:options.interactions } : {}) });
  fireEvent.click(await rendered.recipients.findByRole('option'));
  await rendered.slot.findByText(options.card?.interim ?? options.card?.question ?? 'Question one');
  return { ...rendered, at, pass: (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); }) };
}
it('shows a slot wait in the chat and the list after ten seconds, and returns to work on the grant', async () => {
  let queued: object[] = [];
  const { slot, at, pass } = await openWaiting({ rpc:{ slotQueue: () => ({ queued }) } });
  queued = [{ threadId:'thr_one', pool:'heavy', createdAt:at, machine:'This Mac', place:2 }];
  await pass(6000);
  expect(slot.queryByRole('button', { name:/Waiting for a free slot/ })).toBeNull();
  expect(slot.queryByRole('img', { name:'Waiting for a free slot' })).toBeNull();
  await pass(6000);
  expect(slot.getByRole('button', { name:/^Waiting for a free slot · 1\ds$/ })).toBeTruthy();
  expect(slot.getByText('This Mac · 2nd in line')).toBeTruthy();
  expect(slot.getByRole('img', { name:'The agent is waiting' }).getAttribute('data-activity')).toBe('wait');
  // The list shows the clock in place of the working glyph.
  expect(slot.getByRole('img', { name:'Waiting for a free slot' })).toBeTruthy();
  queued = [];
  await pass(6000);
  expect(slot.queryByRole('button', { name:/Waiting for a free slot/ })).toBeNull();
  expect(slot.queryByRole('img', { name:'Waiting for a free slot' })).toBeNull();
  expect(slot.getByRole('button', { name:/^Running a command/ })).toBeTruthy();
  expect(slot.getByRole('img', { name:'The agent is working' })).toBeTruthy();
});
it('looks as before when Slots cannot be read, a lease title left open', async () => {
  const { slot, pass } = await openWaiting({ thread:{ providerId:'local-models' }, item:{ type:'toolCall', tool:'other', presentation:{ label:{ pending:'Running tool' }, title:'Waiting for a Slots local-model lease on local' } }, rpc:{ slotQueue: () => { throw new Error('Plugin slots is not installed'); } } });
  await pass(15000);
  expect(slot.getByRole('button', { name:/^Running other/ })).toBeTruthy();
  expect(slot.getByRole('img', { name:'The agent is working' })).toBeTruthy();
});
it('says a local model is loading in the chat and the list, with nothing queued', async () => {
  const { slot, pass } = await openWaiting({ thread:{ providerId:'local-models' }, item:{ type:'toolCall', tool:'other', presentation:{ label:{ pending:'Running tool' }, title:'Waiting for Example-2-Mini' } }, rpc:{ slotQueue: () => ({ queued:[] }) } });
  await pass(12000);
  expect(slot.getByRole('button', { name:/^Loading the model · / })).toBeTruthy();
  expect(slot.getByText('Example-2-Mini')).toBeTruthy();
  expect(slot.getByRole('img', { name:'Loading the model' })).toBeTruthy();
});
it('highlights only a wait for approval', async () => {
  let at = 0;
  const { slot, at: opened, pass } = await openWaiting({ thread:{ hasPendingInteraction:true }, rpc:{ slotQueue: () => ({ queued:[] }) }, interactions:{ list: async () => [{ id:'int_one', threadId:'thr_one', status:'pending', createdAt:at, payload:{ kind:'approval', reason:'Run the release script', availableDecisions:['allow_once','deny'], subject:{ kind:'command', command:'release', cwd:null } } }] } });
  at = opened;
  await pass(12000);
  const line = slot.getByRole('button', { name:/^Needs your approval · / });
  expect(line.className).toContain('text-attention');
  expect(line.closest('[data-wait="approval"]')!.textContent).toContain('Run the release script');
  // The list keeps its asking glyph, with no clock.
  expect(slot.queryByRole('img', { name:'Needs your approval' })).toBeNull();
});
const pendingCards: [string, Partial<Item>, string][] = [
  ['an incoming message being worked on', { kind:'update', status:'waiting', question:'Task from a lead', trigger:{ kind:'plugin', sourceId:'work-board', sourceTitle:null } }, 'Working on the message'],
  ['the owner message still unanswered', { status:'waiting' }, 'Waiting for the answer'],
  ['an interim reply', { status:'deferred', interim:'Looking into it', interimSeq:2 }, 'Interim reply, work in progress'],
];
it.each(pendingCards)('draws one waiting row and one robot under %s', async (_, fields, robot) => {
  let queued: object[] = [];
  const { slot, at, pass } = await openWaiting({ card:{ ...base, answer:null, answerSeq:null, ...fields } as Item, rpc:{ slotQueue: () => ({ queued }) } });
  // The chat's own robots; the list and the header have other names.
  const robots = () => Array.from(slot.container.querySelectorAll('[data-chat-column] [data-activity]')).map(node => node.getAttribute('data-activity'));
  queued = [{ threadId:'thr_one', pool:'heavy', createdAt:at, machine:'This Mac', place:1 }];
  await pass(12000);
  expect(slot.getAllByRole('button', { name:/^Waiting for a free slot · / })).toHaveLength(1);
  expect(slot.getAllByText('This Mac · 1st in line')).toHaveLength(1);
  expect(robots()).toEqual(['wait']);
  queued = [];
  await pass(6000);
  expect(slot.queryByRole('button', { name:/Waiting for a free slot/ })).toBeNull();
  expect(robots()).toHaveLength(1);
  expect(slot.getByRole('img', { name:robot })).toBeTruthy();
});
it('does not show a slot wait sampled by Slots under ten seconds, however late the reply', async () => {
  let reply: object = { queued:[] };
  const { slot, at, pass } = await openWaiting({ rpc:{ slotQueue: () => reply } });
  const queued = [{ threadId:'thr_one', pool:'heavy', createdAt:at, machine:'This Mac', place:1 }];
  reply = { at:at + 9999, queued };
  await pass(16000);
  expect(slot.queryByRole('img', { name:'Waiting for a free slot' })).toBeNull();
  reply = { at:at + 10000, queued };
  await pass(6000);
  expect(slot.getByRole('img', { name:'Waiting for a free slot' })).toBeTruthy();
});
it('does not show a slot wait from a read older than ten seconds after the request', async () => {
  let queued: object[] = [];
  const { slot, at, pass } = await openWaiting({ rpc:{ slotQueue: () => ({ queued }) } });
  // Ten seconds old at 12 s here: read at 10 s, granted before the next read at 15 s.
  queued = [{ threadId:'thr_one', pool:'heavy', createdAt:at + 2000, machine:'This Mac', place:1 }];
  await pass(11000);
  queued = [];
  await pass(3500);
  expect(slot.queryByRole('button', { name:/Waiting for a free slot/ })).toBeNull();
  expect(slot.queryByRole('img', { name:'Waiting for a free slot' })).toBeNull();
});
