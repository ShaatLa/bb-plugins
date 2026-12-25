// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { loadPluginApp, renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { Inbox } from './inbox';
afterEach(() => { cleanup(); localStorage.clear(); history.replaceState(null, '', '/'); vi.useRealTimers(); vi.unstubAllGlobals(); });
const key = 'bb-plugin-answers:page:contacts-hidden';
const rpc = { recipients: () => ({ recipients: [{ threadId: 'thr_one', threadTitle: 'One', projectId: null, projectName: null, unread: 0, lastAt: 1, preview: '' }] }), list: () => ({ items: [], nextCursor: null }), counts: () => ({ unread: 0, waiting: 0, forMe: 0, inbox: 0 }) };
const sdk = { threads: { queuedMessages: { list: async () => [] }, context: async () => ({ usage: null }) } };
it('hides and restores the contacts column and resize handle only on wide screens', async () => {
  const app = await loadPluginApp(() => import('./app'));
  const page = renderSlot(app.navPanels[0]!, { subPath: '' }, { rpc, sdk });
  const column = () => page.container.querySelector('[data-contacts-column]')!;
  fireEvent.click(page.getByRole('button', { name: 'Hide contacts' }));
  expect(column().classList.contains('min-[640px]:hidden')).toBe(true);
  expect(column().hasAttribute('hidden')).toBe(false);
  expect(page.getByRole('separator', { name: 'Resize contacts' }).classList.contains('min-[640px]:hidden')).toBe(true);
  await waitFor(() => expect(localStorage.getItem(key)).toBe('true'));
  fireEvent.click(page.getByRole('button', { name: 'Show contacts' }));
  expect(column().classList.contains('min-[640px]:hidden')).toBe(false);
  await waitFor(() => expect(localStorage.getItem(key)).toBe('false'));
});
it('remembers hidden contacts across remounts and still accepts sidebar selections', async () => {
  history.replaceState(null, '', '/plugins/agent-hub/agent-hub');
  const app = await loadPluginApp(() => import('./app'));
  const first = renderSlot(app.navPanels[0]!, { subPath: '' }, { rpc, sdk });
  fireEvent.click(first.getByRole('button', { name: 'Hide contacts' }));
  first.unmount();
  const page = renderSlot(app.navPanels[0]!, { subPath: '' }, { rpc, sdk });
  expect(page.getByRole('button', { name: 'Show contacts' })).toBeTruthy();
  const sidebar = renderSlot(app.threadLists[0]!, { activeThreadId: null, activeProjectId: null, isCompactViewport: false, searchQuery: '', onNavigate: vi.fn() }, { rpc });
  fireEvent.click(await within(sidebar.container).findByRole('option', { name: /One/ }));
  await waitFor(() => expect(within(page.container).getByRole('option', { name: /One/ }).getAttribute('aria-selected')).toBe('true'));
  expect(page.container.querySelector('[data-contacts-column]')!.classList.contains('min-[640px]:hidden')).toBe(true);
});
it('drops the page column and its toggle while bb shows our list', async () => {
  history.replaceState(null, '', '/plugins/agent-hub/agent-hub');
  const app = await loadPluginApp(() => import('./app'));
  const page = renderSlot(app.navPanels[0]!, { subPath: '' }, { rpc, sdk });
  const column = () => page.container.querySelector('[data-contacts-column]')!;
  expect(page.getByRole('button', { name: 'Hide contacts' })).toBeTruthy();
  const sidebar = renderSlot(app.threadLists[0]!, { activeThreadId: null, activeProjectId: null, isCompactViewport: false, searchQuery: '', onNavigate: vi.fn() }, { rpc, sdk });
  await within(sidebar.container).findByRole('option', { name: /One/ });
  await waitFor(() => expect(page.queryByRole('button', { name: 'Hide contacts' })).toBeNull());
  expect(column().classList.contains('min-[640px]:hidden')).toBe(true);
  sidebar.unmount();
  await waitFor(() => expect(page.getByRole('button', { name: 'Hide contacts' })).toBeTruthy());
  expect(column().classList.contains('min-[640px]:hidden')).toBe(false);
});

// A working contact and an idle one to open, so the open chat watches nothing and only the list could read the queue.
function watching() {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const slotQueue = vi.fn(() => ({ queued: [] }));
  const idle = { projectId: null, parentThreadId: null, parentNotifications: 'all', archivedAt: null, pinnedAt: null, sectionId: null, isUnread: false, status: 'idle', runtimeStatus: 'idle', queuedWork: 'none', hasPendingInteraction: false, indicator: 'none', activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: false }, environment: null };
  const recipient = (threadId: string, threadTitle: string) => ({ threadId, threadTitle, projectId: null, projectName: null, unread: 0, lastAt: 1, preview: '' });
  const slot = renderSlot({ component: Inbox }, {}, { rpc: { ...rpc, recipients: () => ({ recipients: [recipient('thr_one', 'One'), recipient('thr_two', 'Two')] }), slotQueue }, sdk, sidebarThreads: { threads: [{ ...idle, id: 'thr_one', title: 'One', status: 'active', runtimeStatus: 'active', indicator: 'runtime' }, { ...idle, id: 'thr_two', title: 'Two' }], projects: [] } } as any);
  // How often the queue was read during the next 12 s.
  const reads = async () => { slotQueue.mockClear(); await act(async () => { await vi.advanceTimersByTimeAsync(12000); }); return slotQueue.mock.calls.length; };
  return { slot, reads };
}
it('stops reading the Slots queue while the contacts column is hidden', async () => {
  const { slot, reads } = watching();
  await slot.findByRole('option', { name: /One/ });
  expect(await reads()).toBeGreaterThan(0);
  slot.rerender(<Inbox contactsHidden />);
  expect(await reads()).toBe(0);
  slot.rerender(<Inbox />);
  expect(await reads()).toBeGreaterThan(0);
});
it('stops reading the Slots queue on a phone while a chat covers the list', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const { slot, reads } = watching();
  const other = await slot.findByRole('option', { name: /Two/ });
  expect(await reads()).toBeGreaterThan(0);
  fireEvent.click(other);
  expect(await reads()).toBe(0);
});
