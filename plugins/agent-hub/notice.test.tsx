// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, waitFor, within } from '@testing-library/react';
vi.mock('@get-bb/plugin-sdk/app', async importOriginal => ({ ...await importOriginal<typeof import('@get-bb/plugin-sdk/app')>(), experimental_copyToClipboard: vi.fn(async () => true) }));
import { experimental_copyToClipboard } from '@get-bb/plugin-sdk/app';
import { loadPluginApp, renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { itemSchema, NOTICE_THREAD, type Item } from './contract';

// jsdom lacks these; the Radix Select of the session picker needs them.
Element.prototype.scrollIntoView = () => {};
Element.prototype.hasPointerCapture = () => false;
afterEach(() => { cleanup(); localStorage.clear(); vi.clearAllMocks(); });
const now = Date.now();
const notice = (over: Partial<Item> = {}): Item => itemSchema.parse({
  id: 'ans_notice', kind: 'update', threadId: NOTICE_THREAD, projectId: 'proj_example', threadTitle: null, projectName: 'Example project', status: 'answered', question: 'Check report',
  questionSeq: null, requestId: null, turnId: null, candidate: null, candidateSeq: null, interim: null, interimSeq: null, answer: 'Preview of the report', answerSeq: null, answerSource: 'agent', resolveTurnId: null, note: null,
  snoozedUntil: null, failedAt: null, likelyInterim: false, options: null, taskKey: null, readAt: null, pinned: false, dismissedAt: null, threadDeleted: false, createdAt: now, updatedAt: now, asks: true,
  trigger: { kind: 'plugin', sourceId: 'example-plugin', sourceTitle: null }, notice: { source: 'example-plugin', managerThreadId: 'thr_manager', bytes: 90000, truncated: true }, ...over,
});

async function stack(items: Item[], listed = true, extra: { noticeAction?: (input: any) => unknown; threads?: unknown[] } = {}) {
  localStorage.setItem('bb-plugin-answers:page:questions', 'true');
  const app = await loadPluginApp(() => import('./app'));
  const noticeBody = vi.fn(() => ({ markdown: 'The FULL report' })), markRead = vi.fn(() => ({ ok: true }));
  const noticeDone = vi.fn(() => ({ ok: true })), noticeAction = vi.fn(extra.noticeAction ?? (() => ({ message: 'Applied' })));
  const lists: any[] = [];
  const slot = renderSlot(app.navPanels[0]!, { subPath: '' }, { rpc: {
    recipients: () => ({ recipients: [] }), noticeBody, markRead, noticeDone, noticeAction, counts: () => ({ unread: items.length, waiting: 0, forMe: 0, inbox: items.length }),
    list: (input: any) => { lists.push(input); return { items: input.notices ? items.filter(item => !input.threadId || item.threadId === input.threadId) : [], nextCursor: null }; },
  }, ...(extra.threads ? { sidebarThreads: { threads: extra.threads, projects: [] } } : {}) } as any);
  if (listed) await waitFor(() => expect(slot.container.querySelector('section[aria-label="Check report"]')).toBeTruthy());
  return { slot, noticeBody, markRead, noticeDone, noticeAction, lists };
}

describe('notices in the Questions section', () => {
  it('lists a thread-less notice with its project and sender, and links to no thread', async () => {
    const { slot } = await stack([notice()]);
    expect(slot.getByText(/Example project · Report from example-plugin/)).toBeTruthy();
    expect(slot.queryByRole('link', { name: 'Open thread' })).toBeNull();
    expect(slot.queryByRole('link', { name: /Open in/ })).toBeNull();
    expect(slot.queryByRole('button', { name: 'Copy link' })).toBeNull();
    expect(slot.getByRole('link', { name: 'Intended manager' }).getAttribute('href')).toBe('/projects/proj_example/threads/thr_manager');
    expect(slot.getByRole('button', { name: /^Questions/ }).textContent).toContain('1');
  });

  it('leaves a notice that has a chat out of Questions', async () => {
    const { slot } = await stack([notice({ threadId: 'thr_manager' })], false);
    await waitFor(() => expect(slot.getByText(/No questions for you/)).toBeTruthy());
    expect(slot.queryByText('Check report')).toBeNull();
    expect(slot.getByRole('button', { name: /^Questions/ }).textContent).not.toContain('1');
  });

  it('loads the full report only when asked, and copies it then', async () => {
    const { slot, noticeBody } = await stack([notice()]);
    expect(noticeBody).not.toHaveBeenCalled();
    expect(slot.getByText('Preview of the report')).toBeTruthy();
    fireEvent.click(slot.getByRole('button', { name: 'Show full report' }));
    await slot.findByText('The FULL report');
    expect(noticeBody).toHaveBeenCalledTimes(1);
    expect(noticeBody.mock.calls[0]).toEqual([{ id: 'ans_notice' }]);
    expect(slot.queryByRole('button', { name: 'Show full report' })).toBeNull();
    fireEvent.click(slot.getByRole('button', { name: 'Copy' }));
    expect(experimental_copyToClipboard).toHaveBeenCalledWith({ text: 'The FULL report' });
  });

  it('offers no full-report button for a report that fits', async () => {
    const { slot } = await stack([notice({ notice: { source: 'example-plugin', managerThreadId: null, bytes: 20, truncated: false } })]);
    expect(slot.queryByRole('button', { name: 'Show full report' })).toBeNull();
  });

  it('lists unsettled notices and settles one with Done, which replaces Mark read', async () => {
    const { slot, noticeDone, lists } = await stack([notice()]);
    expect(lists.find(input => input.notices)).toMatchObject({ view: 'all', notices: true, unsettled: true, threadId: NOTICE_THREAD });
    expect(slot.queryByRole('button', { name: 'Mark read' })).toBeNull();
    fireEvent.click(slot.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(noticeDone).toHaveBeenCalledWith({ id: 'ans_notice' }));
  });
});

describe('notice actions', () => {
  const actions = [
    { id: 'assign-manager', label: 'Assign manager', input: { kind: 'thread' as const, label: 'Manager' } },
    { id: 'withdraw', label: 'Withdraw proposal', input: { kind: 'text' as const, label: 'Reason' } },
    { id: 'ping', label: 'Ping' },
  ];
  const withActions = (over: Partial<NonNullable<Item['notice']>> = {}) => notice({ notice: { source: 'example-plugin', managerThreadId: null, bytes: 20, truncated: false, actions, pending: null, settledAt: null, settledBy: null, ...over } });
  const idle = { status: 'idle', runtimeStatus: 'idle', archivedAt: null, parentThreadId: null, updatedAt: 1 };

  it('runs an action without input on tap and shows the plugin message', async () => {
    const { slot, noticeAction } = await stack([withActions()]);
    expect(slot.getByRole('button', { name: 'Done' })).toBeTruthy();
    fireEvent.click(slot.getByRole('button', { name: 'Ping' }));
    await waitFor(() => expect(noticeAction).toHaveBeenCalledWith({ id: 'ans_notice', action: 'ping' }));
    expect((await slot.findByRole('status')).textContent).toBe('Applied');
  });

  it('the text step sends the trimmed value and cannot send whitespace', async () => {
    const { slot, noticeAction } = await stack([withActions()]);
    fireEvent.click(slot.getByRole('button', { name: 'Withdraw proposal' }));
    const form = within(slot.container.querySelector('form')!), field = form.getByRole('textbox', { name: 'Reason' });
    fireEvent.change(field, { target: { value: '   ' } });
    expect((form.getByRole('button', { name: 'Withdraw proposal' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(field, { target: { value: '  no longer needed ' } });
    fireEvent.click(form.getByRole('button', { name: 'Withdraw proposal' }));
    await waitFor(() => expect(noticeAction).toHaveBeenCalledWith({ id: 'ans_notice', action: 'withdraw', value: 'no longer needed' }));
  });

  it("the session picker lists the project's live sessions, child sessions included, and sends the choice", async () => {
    const threads = [
      { ...idle, id: 'thr_top', title: 'Top session', projectId: 'proj_example', updatedAt: 2 },
      { ...idle, id: 'thr_child', title: 'Child session', projectId: 'proj_example', parentThreadId: 'thr_top', updatedAt: 3 },
      { ...idle, id: 'thr_gone', title: 'Archived session', projectId: 'proj_example', archivedAt: 5 },
      { ...idle, id: 'thr_other', title: 'Other project session', projectId: 'proj_other' },
    ];
    const { slot, noticeAction } = await stack([withActions()], true, { threads });
    fireEvent.click(slot.getByRole('button', { name: 'Assign manager' }));
    fireEvent.keyDown(slot.getByRole('combobox', { name: 'Manager' }), { key: 'Enter' });
    await slot.findByRole('option', { name: 'Child session' });
    expect(slot.getAllByRole('option').map(option => option.textContent)).toEqual(['Child session', 'Top session']);
    fireEvent.click(slot.getByRole('option', { name: 'Top session' }));
    const form = within(slot.container.querySelector('form')!);
    fireEvent.click(form.getByRole('button', { name: 'Assign manager' }));
    await waitFor(() => expect(noticeAction).toHaveBeenCalledWith({ id: 'ans_notice', action: 'assign-manager', value: 'thr_top' }));
  });

  it("shows the plugin's error inline and keeps the buttons", async () => {
    const { slot } = await stack([withActions()], true, { noticeAction: () => { throw new Error('The proposal changed since this notice'); } });
    fireEvent.click(slot.getByRole('button', { name: 'Ping' }));
    expect((await slot.findByRole('alert')).textContent).toContain('The proposal changed since this notice');
    expect(slot.getByRole('button', { name: 'Ping' })).toBeTruthy();
  });

  it('a running action disables the row', async () => {
    const { slot } = await stack([withActions({ pending: { action: 'ping', at: now, unknown: false } })]);
    expect(slot.getByText('Ping…')).toBeTruthy();
    for (const name of ['Ping', 'Done']) expect((slot.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('an unknown outcome offers only Retry and Close anyway, which says it stops nothing at the source', async () => {
    const { slot, noticeAction, noticeDone } = await stack([withActions({ pending: { action: 'withdraw', at: now, unknown: true } })]);
    expect(slot.getByText('The outcome of Withdraw proposal is unknown.')).toBeTruthy();
    expect(slot.getByText('Closing does not stop Withdraw proposal in example-plugin; check it there.')).toBeTruthy();
    expect(slot.queryByRole('button', { name: 'Done' })).toBeNull();
    expect(slot.queryByRole('button', { name: 'Ping' })).toBeNull();
    fireEvent.click(slot.getByRole('button', { name: 'Retry Withdraw proposal' }));
    await waitFor(() => expect(noticeAction).toHaveBeenCalledWith({ id: 'ans_notice', action: 'withdraw' }));
    fireEvent.click(slot.getByRole('button', { name: 'Close anyway' }));
    await waitFor(() => expect(noticeDone).toHaveBeenCalledWith({ id: 'ans_notice', force: true }));
  });

  it('a settled notice in a chat shows what settled it instead of the buttons', async () => {
    const { ItemCard } = await import('./app');
    for (const [settledBy, text] of [['assign-manager', 'Assign manager · done'], ['done', 'Done']] as const) {
      const slot = renderSlot({ component: () => <ul><ItemCard item={{ ...withActions({ settledAt: now, settledBy }), threadId: 'thr_manager' }} chat /></ul> }, {}, { rpc: {} } as any);
      expect(slot.getByText(text)).toBeTruthy();
      expect(slot.queryByRole('button', { name: 'Ping' })).toBeNull();
      slot.unmount();
    }
  });
});

describe('a notice in a chat', () => {
  it('shows the preview and loads the full report on request', async () => {
    const { ItemCard } = await import('./app');
    const noticeBody = vi.fn(() => ({ markdown: 'The FULL report' }));
    const slot = renderSlot({ component: () => <ul><ItemCard item={notice({ threadId: 'thr_manager' })} chat /></ul> }, {}, { rpc: { noticeBody } } as any);
    expect(slot.getByText('Preview of the report')).toBeTruthy();
    expect(slot.getByText('Check report')).toBeTruthy();
    fireEvent.click(slot.getByRole('button', { name: 'Show full report' }));
    await slot.findByText('The FULL report');
    expect(slot.getAllByRole('button', { name: 'Copy link' }).length).toBeGreaterThan(0);
  });
});
