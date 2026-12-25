// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { beginContactDrag, selectContact } from './open-chat';
import { AgentHubContacts, ContactsList, useContacts } from './contacts';
import { COMPOSE_KEY } from './drafts';
const navigate = vi.hoisted(() => ({ toThread: vi.fn(), toPluginPanel: vi.fn() }));
vi.mock('./open-chat', async original => ({ ...await original<typeof import('./open-chat')>(), beginContactDrag: vi.fn() }));
vi.mock('@get-bb/plugin-sdk/app', async importOriginal => ({ ...await importOriginal<typeof import('@get-bb/plugin-sdk/app')>(), useBbNavigate: () => navigate, experimental_useSidebarNavigation: () => ({items:[{id:'answers/answers',action:{kind:'open-plugin-panel',pluginId:'agent-hub',panelId:'agent-hub'}}]}), experimental_useSidebarNavigationSplit: (_id:string, options?:{onDragStart?:()=>void}) => ({isAvailable:true,splitProps:{onPointerDown:()=>options?.onDragStart?.()}}), experimental_useSidebarThreadSplit: (id: string) => ({ splitProps: { 'data-thread-split': id, draggable: true } }) }));
afterEach(() => { cleanup(); localStorage.clear(); vi.clearAllMocks(); });
const parent = 'thr_example', child = 'thr_example_child', stored = 'bb-plugin-answers:page:open-subs';
const idle = { projectId: null, parentThreadId: null, parentNotifications: 'all', archivedAt: null, pinnedAt: null, sectionId: null, isUnread: false, status: 'idle', runtimeStatus: 'idle', queuedWork: 'none', hasPendingInteraction: false, indicator: 'none', activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: false }, environment: null };
function setup(open = false, sidebar = false, selected = parent, asking: string[] = [], childFields: object = {}, subUnread: Record<string, number> = {}, extra: object[] = [], active = child, parentUnread = 1) {
  if (open) localStorage.setItem(stored, JSON.stringify([parent]));
  const onSelect = vi.fn(), onNavigate = vi.fn(), markThreadRead = vi.fn(() => ({ batch: null, count: 1 }));
  function Contacts() { return <ContactsList model={useContacts(selected)} selected={selected} onSelect={onSelect} onNavigate={onNavigate} />; }
  const slot = renderSlot({ component: sidebar ? AgentHubContacts : Contacts }, { activeThreadId: active, activeProjectId: null, isCompactViewport: false, searchQuery: '', onNavigate }, { rpc: { recipients: () => ({ asking, subUnread, recipients: [{ threadId: parent, threadTitle: 'Parent', projectId: null, projectName: null, unread: parentUnread, lastAt: 1, preview: '' }] }), markThreadRead }, sidebarThreads: { threads: [{ ...idle, id: parent, title: 'Parent' }, { ...idle, id: child, title: 'Child', parentThreadId: parent, ...childFields }, { ...idle, id: 'thr_example_quiet', title: 'Quiet', parentThreadId: parent }, ...extra], projects: [] } } as any);
  return { slot, onSelect, onNavigate, markThreadRead };
}
const working = { status: 'active', runtimeStatus: 'active', indicator: 'runtime' };
function watching(childFields: object, extra: object[]) {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const at = Date.now(), slotQueue = vi.fn(() => ({ queued: [{ threadId: child, pool: 'heavy', createdAt: at, machine: 'This Mac', place: 1 }] }));
  const events = { list: async () => [{ type: 'item/started', createdAt: at, data: { item: { id: 'item_one', type: 'commandExecution', command: 'slots-run --job check -- npm test' } } }] };
  function Contacts() { return <ContactsList model={useContacts(undefined)} onSelect={() => {}} />; }
  const slot = renderSlot({ component: Contacts }, {}, { rpc: { recipients: () => ({ recipients: [{ threadId: parent, threadTitle: 'Parent', projectId: null, projectName: null, unread: 0, lastAt: 1, preview: '' }] }), slotQueue }, sdk: { threads: { events } }, sidebarThreads: { threads: [{ ...idle, id: parent, title: 'Parent' }, { ...idle, id: child, title: 'Child', parentThreadId: parent, ...childFields }, ...extra], projects: [] } } as any);
  return { slot, slotQueue, pass: (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); }) };
}
it('counts a sub-session that waits for a slot apart from the working ones', async () => {
  const { slot, pass } = watching(working, [{ ...idle, ...working, id: 'thr_example_busy', title: 'Busy', parentThreadId: parent }]);
  try {
    expect(await slot.findByText('2 sub · 2 working')).toBeTruthy();
    await pass(12000);
    expect(slot.getByText('2 sub · 1 working · 1 waiting')).toBeTruthy();
  } finally { vi.useRealTimers(); }
});
it('does not read the Slots queue for working threads the list does not show', async () => {
  const unlisted = { ...idle, ...working, id: 'thr_example_other', title: 'Other' };
  const { slot, slotQueue, pass } = watching({}, [unlisted, { ...unlisted, id: 'thr_example_other_child', parentThreadId: 'thr_example_other' }]);
  try {
    await slot.findByRole('option', { name: /Parent/ });
    await pass(12000);
    expect(slotQueue).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
it('toggles and stores sub-sessions only through a separate chevron button', async () => {
  const { slot, onSelect, onNavigate, markThreadRead } = setup();
  const chevron = await slot.findByRole('button', { name: 'Show sub-sessions' });
  expect(chevron.closest('button button')).toBeNull();
  expect(chevron.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(chevron);
  expect(slot.getByRole('list', { name: 'Sub-sessions of Parent' })).toBeTruthy();
  expect(slot.getByRole('button', { name: 'Hide sub-sessions' }).getAttribute('aria-expanded')).toBe('true');
  await waitFor(() => expect(JSON.parse(localStorage.getItem(stored)!)).toEqual([parent]));
  expect(onSelect).not.toHaveBeenCalled(); expect(onNavigate).not.toHaveBeenCalled(); expect(markThreadRead).not.toHaveBeenCalled();
  slot.unmount();
  const restored = setup();
  fireEvent.click(await restored.slot.findByRole('button', { name: 'Hide sub-sessions' }));
  expect(restored.slot.queryByRole('list', { name: 'Sub-sessions of Parent' })).toBeNull();
  await waitFor(() => expect(JSON.parse(localStorage.getItem(stored)!)).toEqual([]));
});
it('keeps the tree open on a second contact click and marks it read', async () => {
  const { slot, onSelect, markThreadRead } = setup(true);
  fireEvent.click(await slot.findByRole('option', { name: /Parent/ }));
  await waitFor(() => expect(markThreadRead).toHaveBeenCalledWith({ threadId: parent }));
  expect(onSelect).toHaveBeenCalledWith(parent);
  expect(slot.queryByRole('list', { name: 'Sub-sessions of Parent' })).not.toBeNull();
});
it('opens a sub-session in Answers and closes the mobile sidebar', async () => {
  const { slot, onSelect, onNavigate } = setup(true);
  fireEvent.click(await slot.findByRole('button', { name: 'Child' }));
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(child);
  expect(navigate.toThread).not.toHaveBeenCalled();
  expect(onNavigate).toHaveBeenCalledOnce();
});
it('highlights the sub-session bb currently shows', async () => {
  const { slot } = setup(true, true);
  expect((await slot.findByText('Child')).closest('button')?.getAttribute('aria-current')).toBe('page');
  expect(slot.getByRole('option', { name: /Parent/ }).getAttribute('aria-selected')).toBe('false');
});
it('highlights the selected page sub-session without highlighting its parent', async () => {
  const { slot } = setup(true, false, child);
  const row = (await slot.findByText('Child')).closest('button');
  expect(row?.getAttribute('aria-current')).toBe('page'); expect(row?.className).toContain('bg-state-active');
  expect(slot.getByRole('option', { name: /Parent/ }).getAttribute('aria-selected')).toBe('false');
});
it('starts an Answers navigation split drag for the sub-session', async () => {
  const { slot } = setup(true);
  fireEvent.pointerDown((await slot.findByText('Child')).closest('button')!);
  expect(beginContactDrag).toHaveBeenCalledExactlyOnceWith(child);
});
it('shows three brightness levels: unread full, working without news in between, idle dimmed', async () => {
  const rows = [['thr_example_unread', 1, 'idle'], ['thr_example_working', 0, 'active'], ['thr_example_idle', 0, 'idle']] as const;
  function Contacts() { return <ContactsList model={useContacts(undefined)} onSelect={() => {}} />; }
  const slot = renderSlot({ component: Contacts }, {}, { rpc: { recipients: () => ({ recipients: rows.map(([threadId, unread]) => ({ threadId, threadTitle: threadId.slice(11), projectId: null, projectName: null, unread, lastAt: 1, preview: '' })) }) }, sidebarThreads: { threads: rows.map(([id, , status]) => ({ ...idle, id, title: id.slice(11), ...(status === 'active' ? { status: 'active', runtimeStatus: 'active', indicator: 'runtime' } : {}) })), projects: [] } } as any);
  const row = async (name: string) => (await slot.findByRole('option', { name: new RegExp(name) })).className.split(' ');
  expect(await row('unread')).not.toEqual(expect.arrayContaining(['opacity-50'])); expect(await row('unread')).not.toContain('opacity-80');
  expect(await row('working')).toContain('opacity-80');
  expect(await row('idle')).toContain('opacity-50');
});
it('shows bb\'s draft pencil instead of the time or spinner while the Answers composer holds unsent text', async () => {
  localStorage.setItem(COMPOSE_KEY, JSON.stringify({ thr_example_draft: { text: 'half typed', files: [] }, thr_example_busy: { text: 'more', files: [] }, thr_example_empty: { text: '  ', files: [] } }));
  const rows = [['thr_example_draft', 'idle'], ['thr_example_busy', 'active'], ['thr_example_empty', 'idle']] as const;
  function Contacts() { return <ContactsList model={useContacts(undefined)} onSelect={() => {}} />; }
  const slot = renderSlot({ component: Contacts }, {}, { rpc: { recipients: () => ({ recipients: rows.map(([threadId]) => ({ threadId, threadTitle: threadId.slice(12), projectId: null, projectName: null, unread: 0, lastAt: 1, preview: '' })) }) }, sidebarThreads: { threads: rows.map(([id, status]) => ({ ...idle, id, title: id.slice(12), ...(status === 'active' ? { status: 'active', runtimeStatus: 'active', indicator: 'runtime' } : {}) })), projects: [] } } as any);
  const glyph = async (name: string) => (await slot.findByRole('option', { name: new RegExp(name) })).querySelector('[data-thread-status-glyph]')?.getAttribute('data-thread-status-glyph');
  expect(await glyph('draft')).toBe('draft');
  expect(await glyph('busy')).toBe('working-draft');
  expect(await glyph('empty')).toBeUndefined();
  localStorage.removeItem(COMPOSE_KEY);
});
it('shows the draft pencil only on the row of the thread whose own composer holds the draft', async () => {
  localStorage.setItem(COMPOSE_KEY, JSON.stringify({ [child]: { text: 'half typed', files: [] } }));
  const { slot } = setup(true);
  const subs = await slot.findByRole('list', { name: 'Sub-sessions of Parent' });
  expect(within(subs).getByRole('img', { name: 'Draft' }).querySelector('[data-thread-status-glyph]')?.getAttribute('data-thread-status-glyph')).toBe('draft');
  expect(slot.getByRole('option', { name: /Parent/ }).querySelector('[data-thread-status-glyph="draft"]')).toBeNull();
  slot.unmount();
  // Collapsed, the child's draft does not roll up to the parent either.
  localStorage.removeItem(stored);
  const collapsed = setup(false).slot;
  expect((await collapsed.findByRole('button', { name: 'Show sub-sessions' })).getAttribute('aria-expanded')).toBe('false');
  expect(collapsed.getByRole('option', { name: /Parent/ }).querySelector('[data-thread-status-glyph="draft"]')).toBeNull();
});
it('keeps a sub-session that asks the owner visible under its collapsed parent', async () => {
  for (const [asking, fields] of [[[child], {}], [[], { hasPendingInteraction: true }]] as const) {
    const { slot } = setup(false, false, parent, [...asking], fields);
    const subs = await slot.findByRole('list', { name: 'Sub-sessions of Parent' });
    expect(subs.textContent).toContain('Child'); expect(subs.textContent).not.toContain('Quiet');
    // Only the sub-session's own row shows the question mark: the parent contact carries no copy of it, glyph or status.
    expect(within(subs).getByRole('img', { name: 'Asking you' })).toBeTruthy(); expect(slot.getAllByRole('img', { name: 'Asking you' })).toHaveLength(1);
    expect(slot.getByRole('option', { name: /Parent/ }).querySelector('[data-thread-status-glyph="waiting-for-input"]')).toBeNull();
    expect(slot.getByRole('button', { name: 'Show sub-sessions' })).toBeTruthy();
    slot.unmount();
  }
  const { slot } = setup();
  await slot.findByRole('button', { name: 'Show sub-sessions' });
  expect(slot.queryByRole('list', { name: 'Sub-sessions of Parent' })).toBeNull();
});
it('dims sub-sessions like contacts, except one that asks the owner', async () => {
  const subRow = async (slot: ReturnType<typeof setup>['slot'], name: string) => within(await slot.findByRole('list', { name: 'Sub-sessions of Parent' })).getByText(name).closest('button')!.className.split(' ');
  const open = setup(true);
  expect(await subRow(open.slot, 'Quiet')).toContain('opacity-50');
  open.slot.unmount();
  const busy = setup(true, false, parent, [], { status: 'active', runtimeStatus: 'active', indicator: 'runtime' });
  expect(await subRow(busy.slot, 'Child')).toContain('opacity-80');
  busy.slot.unmount();
  const asking = setup(false, false, parent, [child]);
  const row = await subRow(asking.slot, 'Child');
  expect(row).not.toContain('opacity-50'); expect(row).not.toContain('opacity-80');
});
it('marks a failed grandchild on its own row under collapsed ancestors', async () => {
  const nested = { ...idle, id: 'thr_example_failed', title: 'Failed child', parentThreadId: child, status: 'error' };
  for (const sidebar of [false, true]) {
    const { slot } = setup(false, sidebar, parent, [], {}, {}, [nested]);
    const subs = within(await slot.findByRole('list', { name: 'Sub-sessions of Parent' }));
    const failed = subs.getByText('Failed child').closest('button')!;
    expect(within(failed).getByRole('img', { name: 'Failed' }).classList.contains('text-destructive')).toBe(true);
    expect(failed.classList).not.toContain('opacity-50');
    expect(within(subs.getByText('Child').closest('button')!).queryByRole('img', { name: /failed/i })).toBeNull();
    expect(within(slot.getByRole('option', { name: /Parent/ })).queryByRole('img', { name: /failed/i })).toBeNull();
    slot.unmount();
  }
});
it('shows a working or asking sub-session without giving its status to the contact', async () => {
  const { slot } = setup(false, false, parent, [], { hasPendingInteraction: true, status: 'active', runtimeStatus: 'active', indicator: 'runtime' });
  const subs = within(await slot.findByRole('list', { name: 'Sub-sessions of Parent' }));
  expect(subs.getByRole('img', { name: 'Asking you' })).toBeTruthy();
  expect(slot.getByRole('option', { name: /Parent/ }).querySelector('[data-thread-status-glyph]')).toBeNull();
});
it('shows the question mark, not the working spinner, on a sub-session that asks while it works', async () => {
  const { slot } = setup(false, false, parent, [child], { status: 'active', runtimeStatus: 'active', indicator: 'runtime' });
  const subs = await slot.findByRole('list', { name: 'Sub-sessions of Parent' });
  expect(within(subs).getByRole('img', { name: 'Asking you' })).toBeTruthy(); expect(within(subs).queryByRole('img', { name: 'Working' })).toBeNull();
});
it('badges a sub-session with unread replies to the owner, adds them once to its contact and lists it under a collapsed tree', async () => {
  const nested = 'thr_example_nested';
  for (const sidebar of [false, true]) {
    const { slot } = setup(false, sidebar, parent, [], {}, { [child]: 2, [nested]: 1 }, [{ ...idle, id: nested, title: 'Nested', parentThreadId: child }]);
    expect((await slot.findAllByLabelText('4 unread')).length).toBeGreaterThan(0); // the contact's own 1, the child's 2 and the nested 1
    const subs = within(slot.getByRole('list', { name: 'Sub-sessions of Parent' }));
    expect(subs.getAllByRole('listitem').map(li => li.textContent)).toEqual(['Child2', 'Nested1']);
    expect(subs.getByLabelText('2 unread')).toBeTruthy(); expect(subs.queryByText('Quiet')).toBeNull();
    cleanup();
  }
});
it('keeps the nesting of a collapsed tree: a nested sub-session with unread replies shows under its parent sub-session', async () => {
  const nested = 'thr_example_nested';
  const { slot } = setup(false, false, parent, [], {}, { [nested]: 1 }, [{ ...idle, id: nested, title: 'Nested', parentThreadId: child }]);
  await slot.findAllByLabelText('2 unread');
  const subs = within(slot.getByRole('list', { name: 'Sub-sessions of Parent' }));
  expect(subs.getAllByRole('listitem').map(li => li.textContent)).toEqual(['Child', 'Nested1']);
  const indent = (name: string) => parseInt(subs.getByText(name).closest('button')!.style.paddingLeft);
  expect(indent('Nested')).toBeGreaterThan(indent('Child'));
});
const closedKey = 'bb-plugin-answers:page:closed-subs', nested = 'thr_example_nested', deep = 'thr_example_deep';
const deeper = [{ ...idle, id: nested, title: 'Nested', parentThreadId: child }, { ...idle, id: deep, title: 'Deep', parentThreadId: nested }];
const shown = (slot: ReturnType<typeof setup>['slot']) => within(slot.getByRole('list', { name: 'Sub-sessions of Parent' })).getAllByRole('listitem').map(li => li.firstElementChild!.textContent);
const chevronOf = (slot: ReturnType<typeof setup>['slot'], title: string) => within(within(slot.getByRole('list', { name: 'Sub-sessions of Parent' })).getByText(title).closest('li')!).queryByRole('button', { name: /nested sub-sessions/ });
it('collapses a nested sub-session from its own chevron at any depth, without opening it, and keeps the choice', async () => {
  for (const sidebar of [false, true]) {
    const { slot, onSelect } = setup(true, sidebar, parent, [], {}, {}, deeper);
    await slot.findByText('Deep');
    expect(chevronOf(slot, 'Quiet')).toBeNull(); expect(chevronOf(slot, 'Deep')).toBeNull();
    expect(chevronOf(slot, 'Nested')!.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(chevronOf(slot, 'Nested')!);
    expect(shown(slot)).toEqual(['Child', 'Nested', 'Quiet']); expect(chevronOf(slot, 'Nested')!.getAttribute('aria-label')).toBe('Show nested sub-sessions');
    fireEvent.click(chevronOf(slot, 'Child')!);
    expect(shown(slot)).toEqual(['Child', 'Quiet']);
    await waitFor(() => expect(JSON.parse(localStorage.getItem(closedKey)!)).toEqual([nested, child]));
    expect(onSelect).not.toHaveBeenCalled();
    slot.unmount();
    const restored = setup(true, sidebar, parent, [], {}, {}, deeper);
    await restored.slot.findByText('Child'); expect(shown(restored.slot)).toEqual(['Child', 'Quiet']);
    fireEvent.click(chevronOf(restored.slot, 'Child')!);
    expect(shown(restored.slot)).toEqual(['Child', 'Nested', 'Quiet']);
    cleanup(); localStorage.clear();
  }
});
it('keeps an unread or asking sub-session listed under a collapsed row, with its own badge and the path to it', async () => {
  const quiet = { ...idle, id: 'thr_example_leaf', title: 'Leaf', parentThreadId: child };
  for (const sidebar of [false, true]) {
    localStorage.setItem(closedKey, JSON.stringify([child]));
    const unread = setup(true, sidebar, parent, [], {}, { [child]: 1, [deep]: 2 }, [...deeper, quiet]);
    await unread.slot.findByText('Deep');
    expect(shown(unread.slot)).toEqual(['Child1', 'Nested', 'Deep2', 'Quiet']);
    expect(chevronOf(unread.slot, 'Child')!.getAttribute('aria-expanded')).toBe('false');
    cleanup(); localStorage.setItem(closedKey, JSON.stringify([child]));
    const asking = setup(true, sidebar, parent, [deep], {}, {}, [...deeper, quiet]);
    const deepRow = within((await asking.slot.findByText('Deep')).closest('li')!);
    expect(deepRow.getByRole('img', { name: 'Asking you' })).toBeTruthy(); expect(asking.slot.queryByText('Leaf')).toBeNull();
    cleanup(); localStorage.clear();
  }
});
it('keeps work of a hidden sub-session off its ancestor row', async () => {
  localStorage.setItem(closedKey, JSON.stringify([child]));
  const { slot } = setup(true, false, parent, [], {}, {}, [{ ...deeper[0], status: 'active', runtimeStatus: 'active', indicator: 'runtime' }]);
  const row = within((await slot.findByText('Child')).closest('li')!);
  expect(slot.queryByText('Nested')).toBeNull(); expect(row.queryByRole('img', { name: 'Working' })).toBeNull();
});
it('lists an unread grandchild with the path to it under a collapsed contact and a collapsed row', async () => {
  localStorage.setItem(closedKey, JSON.stringify([nested]));
  const { slot } = setup(false, false, parent, [], {}, { [deep]: 2 }, deeper);
  await slot.findByText('Deep');
  expect(shown(slot)).toEqual(['Child', 'Nested', 'Deep2']);
});
it('does not select the contact while bb shows a sub-session hidden in a collapsed row', async () => {
  localStorage.setItem(closedKey, JSON.stringify([child])); selectContact(parent);
  const { slot } = setup(true, true, parent, [], {}, {}, deeper, deep);
  await slot.findByText('Child');
  expect(slot.queryByText('Deep')).toBeNull();
  expect(slot.getByRole('option', { name: /Parent/ }).getAttribute('aria-selected')).toBe('false');
});
it('highlights an idle contact and idle sub-session with working descendants without adding a working loader', async () => {
  const workingDeep = { ...idle, id: deep, title: 'Deep', parentThreadId: nested, status: 'active', runtimeStatus: 'active', indicator: 'runtime' };
  const { slot } = setup(true, false, parent, [], {}, {}, [
    { ...idle, id: nested, title: 'Nested', parentThreadId: child },
    workingDeep,
  ], child, 0);
  const subs = within(await slot.findByRole('list', { name: 'Sub-sessions of Parent' }));
  const parentOption = slot.getByRole('option', { name: /Parent/ });
  const childBtn = subs.getByText('Child').closest('button')!;
  const nestedBtn = subs.getByText('Nested').closest('button')!;
  const deepBtn = subs.getByText('Deep').closest('button')!;
  const quietBtn = subs.getByText('Quiet').closest('button')!;
  expect(parentOption.className.split(' ')).toContain('opacity-80');
  expect(within(parentOption).queryByRole('img', { name: 'Working' })).toBeNull();
  expect(childBtn.className.split(' ')).toContain('opacity-80');
  expect(within(childBtn).queryByRole('img', { name: 'Working' })).toBeNull();
  expect(nestedBtn.className.split(' ')).toContain('opacity-80');
  expect(within(nestedBtn).queryByRole('img', { name: 'Working' })).toBeNull();
  expect(deepBtn.className.split(' ')).toContain('opacity-80');
  expect(within(deepBtn).getByRole('img', { name: 'Working' })).toBeTruthy();
  expect(quietBtn.className.split(' ')).toContain('opacity-50');
});
