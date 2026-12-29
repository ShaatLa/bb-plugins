// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { ContactsList, useContacts } from './contacts';
const navigate = vi.hoisted(() => ({ toCompose: vi.fn() }));
vi.mock('@get-bb/plugin-sdk/app', async importOriginal => ({ ...await importOriginal<typeof import('@get-bb/plugin-sdk/app')>(), useBbNavigate: () => navigate }));
afterEach(() => { cleanup(); localStorage.clear(); vi.clearAllMocks(); });
const key = 'bb-plugin-answers:page:closed-groups';
const idle = { projectId: 'proj_a', parentThreadId: null, parentNotifications: 'all', archivedAt: null, pinnedAt: null, isPinned: false, sectionId: null, isUnread: false, status: 'idle', runtimeStatus: 'idle', queuedWork: 'none', hasPendingInteraction: false, indicator: 'none', activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: false }, environment: null };
const thread = (id: string, fields: object = {}) => ({ ...idle, id, title: id, ...fields });
const row = (threadId: string, projectId: string | null, projectName: string | null, unread = 0, questions = 0) => ({ threadId, threadTitle: threadId, projectId, projectName, unread, questions, lastAt: 1, preview: '' });
function setup(extra: { failed?: string[]; markThreadsRead?: ReturnType<typeof vi.fn>; undoRead?: ReturnType<typeof vi.fn> } = {}) {
  const onSelect = vi.fn();
  function Contacts() { return <ContactsList model={useContacts('thr_one')} selected="thr_one" onSelect={onSelect} />; }
  const pin = thread('thr_pin', { isPinned: true, pinnedAt: 1, pinSortKey: null, createdAt: 1 });
  const threads = [pin, thread('thr_one', {status: extra.failed?.includes('thr_one') ? 'error' : 'idle'}), thread('thr_two', { hasPendingInteraction: true, indicator: 'waiting-for-input' }), thread('thr_sub', { parentThreadId: 'thr_one', status: extra.failed?.includes('thr_sub') ? 'error' : 'idle' }), thread('thr_deep', { parentThreadId: 'thr_sub', hasPendingInteraction: true }), thread('thr_quiet', { projectId: null })];
  const slot = renderSlot({ component: Contacts }, {}, { rpc: {
    getPreferences: () => ({ groupByProject: true }),
    markThreadsRead: extra.markThreadsRead ?? (() => ({ok:true,batch:"batch",count:2})), undoRead: extra.undoRead ?? (() => ({ok:true,count:2})),
    // thr_one: 3 counted, 2 of them questions; thr_two: 2 messages; thr_sub: 4 replies and 2 questions; thr_deep asks through bb.
    recipients: () => ({ recipients: [row('thr_one', 'proj_a', 'Alpha', 3, 2), row('thr_two', 'proj_a', 'Alpha', 2), row('thr_quiet', null, null)], pinned: [row('thr_pin', 'proj_a', 'Alpha', 1)], subUnread: { thr_sub: 4 }, readableMessages: {thr_one: 1, thr_two: 2, thr_sub: 4, thr_pin: 1}, asking: ['thr_one', 'thr_sub'], openQuestions: { thr_one: 2, thr_sub: 2 } }),
  }, sidebarThreads: { threads, projects: [{ id: 'proj_a', name: 'Alpha', isPersonal: false }] } } as any);
  const group = async (name: string) => within(await within(slot.container).findByRole('group', { name }));
  const title = async (name: string) => (await group(name)).getByRole('button', { name: new RegExp(`^${name}`) });
  return { slot, group, title, threads, Contacts };
}
it('collapses Pinned, a project and No project by their titles and remembers the choice', async () => {
  const first = setup();
  for (const name of ['Pinned', 'Alpha', 'No project']) {
    const button = await first.title(name);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('false');
  }
  expect(first.slot.queryByRole('option')).toBeNull();
  await waitFor(() => expect(JSON.parse(localStorage.getItem(key)!)).toHaveLength(3));
  first.slot.unmount();
  const restored = setup();
  const alpha = await restored.title('Alpha');
  expect(restored.slot.queryByRole('option')).toBeNull();
  fireEvent.click(alpha);
  expect((await restored.group('Alpha')).getAllByRole('option')).toHaveLength(2);
  expect((await restored.group('Pinned')).queryByRole('option')).toBeNull();
});
it('shares the choice between two mounted lists, so a toggle in one keeps the other\'s', async () => {
  const sidebar = setup(), page = setup();
  fireEvent.click(await sidebar.title('Alpha'));
  fireEvent.click(await page.title('No project'));
  for (const list of [sidebar, page]) for (const name of ['Alpha', 'No project']) expect((await list.title(name)).getAttribute('aria-expanded')).toBe('false');
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(['proj_a', '']);
});
it('shows the questions and unread messages of a collapsed group, sub-sessions included, without zeros', async () => {
  const { group, title } = setup();
  const alpha = await group('Alpha');
  await alpha.findByLabelText('5 unread');
  expect(alpha.queryByLabelText(/questions?$/)).toBeNull();
  for (const name of ['Alpha', 'Pinned', 'No project']) fireEvent.click(await title(name));
  // Avatars: thr_one 1 + 4 in sub-sessions, thr_two 2. Questions: 2 + 2 in sub-sessions + bb's own in thr_two and thr_deep.
  expect(alpha.getByLabelText('7 unread messages')).toBeTruthy();
  expect(alpha.getByLabelText('6 questions')).toBeTruthy();
  const pinned = await group('Pinned');
  expect(pinned.getByLabelText('1 unread message')).toBeTruthy();
  expect(pinned.queryByLabelText(/questions?$/)).toBeNull();
  expect((await title('No project')).textContent).toBe('No project');
});
it('keeps the new thread button and project dragging on a collapsed group', async () => {
  const { title, group } = setup();
  fireEvent.click(await title('Alpha'));
  expect((await title('Alpha')).draggable).toBe(true);
  expect((await group('Alpha')).getByRole('button', { name: /^Alpha/ }).closest('[data-reparent-key="group:proj_a"]')).not.toBeNull();
  fireEvent.click((await group('Alpha')).getByRole('button', { name: 'New thread in Alpha' }));
  expect(navigate.toCompose).toHaveBeenCalledWith({ projectId: 'proj_a', focusPrompt: true });
});

it('counts failed threads including sub-sessions only on a collapsed header', async () => {
  const {group,title}=setup({failed:['thr_one','thr_sub']});
  const alpha=await group('Alpha');
  expect(alpha.queryByLabelText('2 failed threads')).toBeNull();
  fireEvent.click(await title('Alpha'));
  expect(alpha.getByLabelText('2 failed threads')).toBeTruthy();
  fireEvent.click(await title('Alpha'));
  expect(alpha.getAllByLabelText('Failed')).toHaveLength(2);
});
it('marks just the group and keeps independent undo buttons', async () => {
  const markThreadsRead=vi.fn(({threadIds}: {threadIds:string[]}) => ({ok:true,batch:threadIds.includes('thr_pin') ? 'pinned' : 'alpha',count:1}));
  const undoRead=vi.fn(() => ({ok:true,count:1}));
  const {group,title}=setup({markThreadsRead,undoRead});
  fireEvent.click(await title('Alpha'));
  fireEvent.click((await group('Alpha')).getByRole('button',{name:'Mark all read in Alpha'}));
  await waitFor(() => expect(markThreadsRead).toHaveBeenCalledWith({threadIds:['thr_one','thr_sub','thr_deep','thr_two']}));
  fireEvent.click((await group('Pinned')).getByRole('button',{name:'Mark all read in Pinned'}));
  await waitFor(() => expect((awaitedUndo())).toBe(2));
  function awaitedUndo() { return document.querySelectorAll('button').length && Array.from(document.querySelectorAll('button')).filter(b => b.textContent === 'Undo').length; }
  fireEvent.click((await group('Alpha')).getByRole('button',{name:'Undo'}));
  await waitFor(() => expect(undoRead).toHaveBeenCalledWith({batch:'alpha'}));
  expect((await group('Pinned')).getByRole('button',{name:'Undo'})).toBeTruthy();
});

it('updates the collapsed failure count when a session recovers or is archived', async () => {
  const {slot,group,title,threads,Contacts}=setup({failed:['thr_one','thr_sub']});
  fireEvent.click(await title('Alpha'));
  expect((await group('Alpha')).getByLabelText('2 failed threads')).toBeTruthy();
  threads.find(t=>t.id==='thr_one')!.status='idle';
  slot.rerender(<Contacts />);
  expect((await group('Alpha')).getByLabelText('1 failed thread')).toBeTruthy();
  threads.find(t=>t.id==='thr_sub')!.archivedAt=1 as any;
  slot.rerender(<Contacts />);
  expect((await group('Alpha')).queryByLabelText(/failed threads?$/)).toBeNull();
});

it('keeps Undo visible for eight seconds', async () => {
  const {group}=setup();
  const alpha=await group('Alpha');
  vi.useFakeTimers();
  try {
    await act(async () => { fireEvent.click(alpha.getByRole('button',{name:'Mark all read in Alpha'})); });
    expect(alpha.getByRole('button',{name:'Undo'})).toBeTruthy();
    act(() => vi.advanceTimersByTime(7750));
    expect(alpha.getByRole('button',{name:'Undo'})).toBeTruthy();
    act(() => vi.advanceTimersByTime(250));
    expect(alpha.queryByRole('button',{name:'Undo'})).toBeNull();
  } finally { vi.useRealTimers(); }
});

it('keeps the collapsed count on title focus and exposes touch-sized controls', async () => {
  const {group,title}=setup();
  const button=await title('Alpha'); fireEvent.click(button); fireEvent.focus(button);
  const alpha=await group('Alpha'), badge=alpha.getByLabelText('7 unread messages');
  expect(badge.className).not.toContain('group-focus-within/project:opacity-0');
  expect(badge.className).toContain('pointer-coarse:!opacity-100');
  const mark=alpha.getByRole('button',{name:'Mark all read in Alpha'});
  expect(mark.title).toBe('Mark all read in Alpha');
  expect(mark.className).toContain('pointer-coarse:ml-0');
  expect(mark.className).toContain('pointer-coarse:w-10');
  const matches=vi.spyOn(mark,'matches').mockImplementation(selector => selector === ':focus-visible');
  fireEvent.focus(mark); expect(badge.className.split(' ')).toContain('opacity-0');
  fireEvent.blur(mark); expect(badge.className.split(' ')).not.toContain('opacity-0'); matches.mockRestore();
  fireEvent.click(mark); expect((await alpha.findByRole('button',{name:'Undo'})).className).toContain('pointer-coarse:min-h-10');
});
