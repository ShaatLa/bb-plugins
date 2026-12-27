// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { InfoTab, DiffTab, WorkBoardTab, requestWorkBoardTask, workBoardTask } from './chat-tabs';
import { setOpenChat } from './open-chat';

const environment = { id: 'env', name: 'Checkout', path: '/repo', isWorktree: true };
const workspace = { branch: { currentBranch: 'feature', defaultBranch: 'main' }, workingTree: { fileCount: 1, files: [], hasUncommittedChanges: true }, mergeBase: { mergeBaseBranch: 'main', aheadCount: 2, behindCount: 1, fileCount: 7, files: [{ path: 'a.ts', status: 'M', insertions: 3, deletions: 1 }], commits: Array.from({ length: 6 }, (_, i) => ({ sha: `sha${i}`, shortSha: `s${i}`, subject: `Commit ${i}` })) } };
const file = { path: 'a.ts', revision: 'r1', changeKind: 'modified', additions: 3, deletions: 1, binary: false, loadMode: 'auto' };
const patch = { path: 'a.ts', patch: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n', truncated: false };
function setup(component: typeof InfoTab, rpc = {}, extra: Record<string, unknown> = {}) {
  setOpenChat('thr_one', false);
  const get = vi.fn(async ({ threadId }) => ({ id: threadId, title: threadId === 'parent' ? 'Parent chat' : threadId, parentThreadId: threadId === 'parent' ? null : 'parent', projectId: 'project', environmentId: 'env' }));
  const slot = renderSlot({ component }, {}, { sdk: { threads: { get }, environments: { get: async () => environment }, projects: { get: async () => ({ name: 'Project' }) } }, rpc: { status: () => ({ env: { outcome: 'available', workspace } }), files: () => ({ outcome: 'available', files: [file], initialPatches: [patch], truncated: false }), viewed: () => ({ files: [] }), ...rpc }, ...extra } as any);
  return { slot, get };
}
afterEach(() => { cleanup(); setOpenChat(undefined, false); });
it('hands the open chat to separate tab trees and refreshes after completion', async () => {
  const { slot, get } = setup(InfoTab);
  await slot.findByText('feature');
  act(() => setOpenChat('thr_two', true));
  await waitFor(() => expect(get).toHaveBeenCalledWith({ threadId: 'thr_two' }));
  await slot.findByText('feature');
  const before = get.mock.calls.length;
  act(() => setOpenChat('thr_two', false));
  await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(before));
});
it('shows Info rows and host list expansion from git status', async () => {
  const { slot } = setup(InfoTab);
  await slot.findByText('feature');
  for (const text of ['Parent chat', 'Project', 'Checkout', '/repo', 'Merge base', '2 ahead, 1 behind main, Uncommitted changes', '6 more files not shown']) expect(slot.getAllByText(text).length).toBeGreaterThan(0);
  // The SDK harness delegates list rendering without implementing host expansion.
  expect(slot.getByText('Commit 5').closest('ul')?.getAttribute('data-limit')).toBe('5');

});
it('reads nothing while hidden and shows no-chat state', () => {
  const { slot, get } = setup(InfoTab, {}, { tabVisible: false });
  expect(get).not.toHaveBeenCalled();
  act(() => setOpenChat(undefined, false));
  expect(slot.getByText('No chat open')).toBeTruthy();
});
it.each(['not_applicable', 'unavailable', 'failed'])('fails softly for %s git status', async outcome => {
  const { slot } = setup(InfoTab, { status: () => ({ env: { outcome, message: 'No repository', failure: { message: 'No repository' } } }) });
  await slot.findByText('No repository');
});
it('handles missing environment and unavailable Git RPC', async () => {
  const absent = setup(DiffTab, {}, { sdk: { threads: { get: async () => ({ id: 'thr_one', environmentId: null, projectId: null, parentThreadId: null }) } } });
  await absent.slot.findByText('No environment'); absent.slot.unmount();
  const { slot } = setup(InfoTab, { status: () => { throw new Error('Git unavailable'); } });
  await slot.findByText('Git unavailable');
});
it('renders files and saves and clears revision-aware Viewed marks', async () => {
  let marks: { path: string; revision: string }[] = [];
  const markViewed = vi.fn((input: any) => { marks = [{ path: input.path, revision: input.revision }]; return { ok: true }; });
  const clearViewed = vi.fn(() => { marks = []; return { ok: true }; });
  const files = vi.fn(() => ({ outcome: 'available', files: [file], initialPatches: [patch], truncated: false }));
  const { slot } = setup(DiffTab, { files, viewed: () => ({ files: marks }), markViewed, clearViewed });
  await slot.findByText('a.ts'); expect(slot.getByText('+3')).toBeTruthy();
  fireEvent.click(slot.getByRole('checkbox', { name: 'Viewed' }));
  await waitFor(() => expect(markViewed).toHaveBeenCalledWith({ environmentId: 'env', target: { type: 'uncommitted' }, path: 'a.ts', revision: 'r1' }));
  await waitFor(() => expect((slot.getByRole('checkbox') as HTMLInputElement).checked).toBe(true));
  fireEvent.click(slot.getByRole('checkbox'));
  await waitFor(() => expect(clearViewed).toHaveBeenCalled());
  fireEvent.change(slot.getByRole('combobox', { name: 'Diff target' }), { target: { value: 'branch' } });
  await waitFor(() => expect(files).toHaveBeenCalledWith({ environmentId: 'env', target: { type: 'branch_committed', mergeBaseBranch: 'main' }, ignoreWhitespace: false }));
});
it('leaves an empty host for Work Board to portal its board into, and waits for it', async () => {
  const { slot } = setup(WorkBoardTab);
  const host = slot.container.querySelector<HTMLElement>('[data-work-board-host="board"]')!;
  expect(host.dataset.threadId).toBe('thr_one'); expect(host.childElementCount).toBe(0);
  expect(slot.getByText('Loading…')).toBeTruthy();
  host.setAttribute('data-work-board-ready', 'true');
  await waitFor(() => expect(slot.queryByText('Loading…')).toBeNull());
  act(() => setOpenChat('thr_two', false));
  expect(slot.container.querySelector<HTMLElement>('[data-work-board-host]')!.dataset.threadId).toBe('thr_two');
  await waitFor(() => expect(slot.queryByText('Loading…')).toBeNull());
  host.removeAttribute('data-work-board-ready');
  await slot.findByText('Work Board unavailable');
});
it('opens links Work Board hands over in bb\'s browser', () => {
  const { slot } = setup(WorkBoardTab, {}, { openUrl: () => true });
  const host = slot.container.querySelector<HTMLElement>('[data-work-board-host]')!, link = document.createElement('a');
  host.append(link);
  const event = new CustomEvent('work-board:open-url', { bubbles: true, cancelable: true, detail: { url: 'https://example.com/' } });
  link.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(slot.navigateCalls).toContainEqual({ method: 'openUrl', url: 'https://example.com/' });
});
it.each([true, false])('opens a file Work Board hands over in the right panel, and leaves it to download when the panel does not open (opened: %s)', opened => {
  const { slot } = setup(WorkBoardTab, {}, { openFilePreview: () => opened });
  const host = slot.container.querySelector<HTMLElement>('[data-work-board-host]')!, file = document.createElement('button');
  host.append(file);
  const target = { kind: 'host', hostId: 'host', path: '/files/notes.md' };
  const event = new CustomEvent('work-board:open-file', { bubbles: true, cancelable: true, detail: { target } });
  file.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(opened);
  expect(slot.navigateCalls).toContainEqual({ method: 'experimental_openFilePreview', options: { target, location: null } });
});
it('says Work Board is unavailable when nothing fills the host', async () => {
  vi.useFakeTimers();
  try {
    const { slot } = setup(WorkBoardTab);
    act(() => { vi.advanceTimersByTime(3100); });
    expect(slot.getByText('Work Board unavailable')).toBeTruthy();
  } finally { vi.useRealTimers(); }
});
it('loads on-demand patches using the file revision and surfaces truncation', async () => {
  const patches = vi.fn(({ keys }: { keys: string[] }) => ({ [keys[0]!]: { outcome: 'available', patch: { ...patch, truncated: true } } }));
  const { slot } = setup(DiffTab, { files: () => ({ outcome: 'available', files: [{ ...file, loadMode: 'on_demand' }], initialPatches: [], truncated: true }), patches });
  fireEvent.click(await slot.findByRole('button', { name: 'Load diff' }));
  await slot.findByText('Diff truncated');
  expect(patches).toHaveBeenCalledWith({ keys: [JSON.stringify(['env', { type: 'uncommitted' }, false, 'a.ts', 'r1'])] });
  expect(slot.getByText('More files not shown')).toBeTruthy();
});
it('keeps the selected Diff target through turn completion', async () => {
  const { slot } = setup(DiffTab);
  await slot.findByText('a.ts');
  await waitFor(() => expect((slot.getByRole('option', { name: 'Branch against main' }) as HTMLOptionElement).disabled).toBe(false));
  fireEvent.change(slot.getByRole('combobox'), { target: { value: 'branch' } });
  act(() => setOpenChat('thr_one', true));
  act(() => setOpenChat('thr_one', false));
  await slot.findByText('a.ts');
  expect((slot.getByRole('combobox') as HTMLSelectElement).value).toBe('branch');
});
it('does not mark a file Viewed when the save fails', async () => {
  const { slot } = setup(DiffTab, { markViewed: () => { throw new Error('Cannot save Viewed'); } });
  fireEvent.click(await slot.findByRole('checkbox', { name: 'Viewed' }));
  await slot.findByText('Cannot save Viewed');
  expect((slot.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
});
it('removes the host while the tab is hidden', () => {
  const { slot } = setup(WorkBoardTab, {}, { tabVisible: false });
  expect(slot.container.querySelector('[data-work-board-host]')).toBeNull();
});
it('hands a requested task to the Work Board host, also one asked for while the tab was hidden, and spends it once shown', async () => {
  const hidden = setup(WorkBoardTab, {}, { tabVisible: false });
  act(() => requestWorkBoardTask({ key: 'EXA-1', plan: true }));
  hidden.slot.unmount();
  const { slot } = setup(WorkBoardTab);
  const host = () => slot.container.querySelector<HTMLElement>('[data-work-board-host]')!;
  expect(host().dataset.taskKey).toBe('EXA-1'); expect(host().dataset.taskView).toBe('plan');
  const first = host().dataset.taskRequest;
  act(() => requestWorkBoardTask({ key: 'EXA-1', plan: false }));
  expect(host().dataset.taskKey).toBe('EXA-1'); expect(host().dataset.taskView).toBeUndefined(); expect(host().dataset.taskRequest).not.toBe(first);
  act(() => setOpenChat('thr_two', false));
  await waitFor(() => expect(host().dataset.taskKey).toBeUndefined());
  act(() => requestWorkBoardTask({ key: 'EXA-2', plan: false }));
  slot.unmount();
  const again = setup(WorkBoardTab);
  expect(again.slot.container.querySelector<HTMLElement>('[data-work-board-host]')!.dataset.taskKey).toBeUndefined();
});
it('reads tasks only from same-origin Work Board task and plan links', () => {
  expect(workBoardTask('/plugins/work-board/work-board/task/EXA-1')).toEqual({ key: 'EXA-1', plan: false });
  expect(workBoardTask('/plugins/work-board/work-board/task/EXA-1/plan')).toEqual({ key: 'EXA-1', plan: true });
  expect(workBoardTask(`${window.location.origin}/plugins/work-board/work-board/task/EXA-1?x=1`)).toEqual({ key: 'EXA-1', plan: false });
  for (const href of ['https://example.com/plugins/work-board/work-board/task/EXA-1', '/plugins/work-board/work-board', '/plugins/work-board/work-board/task/EXA-1/comments', '/plugins/work-board/work-board/task/%E0']) expect(workBoardTask(href)).toBeNull();
});
