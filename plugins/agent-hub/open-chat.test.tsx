// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
afterEach(() => { cleanup(); localStorage.clear(); });
it('initializes from the saved chat and publishes selection and completion across trees', async () => {
  localStorage.setItem('bb-plugin-answers:page:selected', JSON.stringify('thr_saved'));
  vi.resetModules();
  const { useOpenChat, setOpenChat } = await import('./open-chat');
  function Reader() { const chat = useOpenChat(); return <span>{chat.threadId ?? 'none'}:{chat.revision}</span>; }
  const first = render(<Reader />), second = render(<Reader />);
  expect(first.container.textContent).toBe('thr_saved:0');
  act(() => setOpenChat('thr_next', true));
  expect(second.container.textContent).toBe('thr_next:1');
  act(() => setOpenChat('thr_next', true));
  expect(first.container.textContent).toBe('thr_next:1');
  act(() => setOpenChat('thr_next', false));
  expect(second.container.textContent).toBe('thr_next:2');
});
it('ignores malformed saved selections', async () => {
  localStorage.setItem('bb-plugin-answers:page:selected', '{broken');
  vi.resetModules();
  const { useOpenChat } = await import('./open-chat');
  function Reader() { return <span>{useOpenChat().threadId ?? 'none'}</span>; }
  expect(render(<Reader />).container.textContent).toBe('none');
});
it('follows the open chat\'s working state without a refetch until its turn completes', async () => {
  vi.resetModules();
  const { useOpenChat, setOpenChat } = await import('./open-chat');
  function Reader() { const chat = useOpenChat(); return <span>{chat.threadId}:{chat.revision}:{String(chat.working)}</span>; }
  const view = render(<Reader />);
  act(() => setOpenChat('thr_a', false)); expect(view.container.textContent).toBe('thr_a:1:false');
  act(() => setOpenChat('thr_a', true)); expect(view.container.textContent).toBe('thr_a:1:true');
  act(() => setOpenChat('thr_a', false)); expect(view.container.textContent).toBe('thr_a:2:false');
});

it('reads a thread and message from Agent Hub links, bb message chips and same-origin URLs only', async () => {
  const { threadLink } = await import('./open-chat');
  expect(threadLink('/projects/pr_one/threads/thr_example?msg=12')).toEqual({ threadId: 'thr_example', seq: 12 });
  expect(threadLink('/threads/thr_example#msg=3')).toEqual({ threadId: 'thr_example', seq: 3 });
  expect(threadLink(`${window.location.origin}/threads/thr_example`)).toEqual({ threadId: 'thr_example', seq: null });
  expect(threadLink('https://example.com/threads/thr_example')).toBeNull();
  expect(threadLink('/threads/thr_example/files')).toBeNull();
  expect(threadLink('/plugins/agent-hub/agent-hub?thread=thr_example')).toBeNull();
});
it('opens the chat a ?thread= link names even when the page\'s first render is thrown away', async () => {
  vi.resetModules();
  const { ContactPageProvider, useSelectedContact } = await import('./open-chat');
  const { Suspense } = await import('react');
  window.history.replaceState(null, '', '/plugins/agent-hub/agent-hub?thread=thr_linked');
  function Reader() { return <span>{useSelectedContact() ?? 'none'}</span>; }
  // A part of the page that is still loading suspends the first render, which React throws away, as in bb's router.
  let loaded = false, release = () => {};
  const loading = new Promise<void>(resolve => { release = () => { loaded = true; resolve(); }; });
  function Loading() { if (!loaded) throw loading; return null; }
  const view = render(<Suspense fallback="…"><ContactPageProvider><Reader /><Loading /></ContactPageProvider></Suspense>);
  await act(async () => { release(); await loading; });
  expect(view.container.textContent).toBe('thr_linked');
  expect(window.location.search).toBe('');
});
it('selects new links in a mounted page and handles history navigation', async () => {
  vi.resetModules();
  const { ContactPageProvider, useSelectedContact } = await import('./open-chat');
  history.replaceState(null, '', '/plugins/agent-hub/agent-hub?thread=thr_first');
  function Reader() { return <span>{useSelectedContact() ?? 'none'}</span>; }
  const view = render(<ContactPageProvider><Reader /></ContactPageProvider>);
  expect(view.container.textContent).toBe('thr_first');
  act(() => history.pushState({ idx: 1 }, '', '/plugins/agent-hub/agent-hub?other=1&thread=thr_second'));
  expect(view.container.textContent).toBe('thr_second');
  expect(location.search).toBe('?other=1');
  expect(history.state).toEqual({ idx: 1 });
  act(() => { history.replaceState(null, '', '/plugins/agent-hub/agent-hub?thread=thr_third'); window.dispatchEvent(new PopStateEvent('popstate')); });
  expect(view.container.textContent).toBe('thr_third');
  expect(location.search).toBe('');
  act(() => history.pushState(null, '', '/plugins/other/page?thread=thr_other'));
  expect(view.container.textContent).toBe('thr_third');
});
it('selects a linked chat when navigating back to a history entry', async () => {
  vi.resetModules();
  const { ContactPageProvider, useSelectedContact } = await import('./open-chat');
  history.replaceState(null, '', '/plugins/agent-hub/agent-hub?thread=thr_back');
  history.pushState(null, '', '/plugins/agent-hub/agent-hub?thread=thr_current');
  function Reader() { return <span>{useSelectedContact() ?? 'none'}</span>; }
  const view = render(<ContactPageProvider><Reader /></ContactPageProvider>);
  expect(view.container.textContent).toBe('thr_current');
  await act(async () => {
    const popped = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));
    history.back();
    await popped;
  });
  expect(view.container.textContent).toBe('thr_back');
  expect(location.search).toBe('');
});
it('keeps a working chat and its completion-driven refreshes unchanged on repeated links', async () => {
  vi.resetModules();
  const { ContactPageProvider, useContactSelection, useOpenChat } = await import('./open-chat');
  const { useEffect } = await import('react');
  history.replaceState(null, '', '/plugins/agent-hub/agent-hub?thread=thr_working');
  const refresh = vi.fn();
  let markWorking = () => {};
  function Reader() {
    const selection = useContactSelection(), chat = useOpenChat();
    markWorking = () => selection.setWorking(true);
    useEffect(() => { refresh(); }, [chat.threadId, chat.revision]);
    return <span>{chat.threadId}:{String(chat.working)}:{chat.revision}</span>;
  }
  const view = render(<ContactPageProvider><Reader /></ContactPageProvider>);
  act(() => markWorking());
  const before = view.container.textContent, refreshes = refresh.mock.calls.length;
  for (let i = 0; i < 2; i++) {
    act(() => history.pushState(null, '', '/plugins/agent-hub/agent-hub?thread=thr_working'));
    expect(location.search).toBe('');
    expect(view.container.textContent).toBe(before);
    expect(refresh).toHaveBeenCalledTimes(refreshes);
  }
  expect(before).toMatch(/^thr_working:true:/);
});
