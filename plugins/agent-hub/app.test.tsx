// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
const change = (element: Element, init: { target: { value?: string; files?: File[] } }) => { if (element.getAttribute('contenteditable') !== null) { (element as HTMLElement).dataset.testValue = init.target.value ?? ''; fireEvent.input(element); } else fireEvent.change(element, init); };
vi.mock('@get-bb/plugin-sdk/app', async importOriginal => ({ ...await importOriginal<typeof import('@get-bb/plugin-sdk/app')>(), experimental_saveFile: vi.fn(async () => 'started') }));
import { useComposer, experimental_saveFile } from '@get-bb/plugin-sdk/app';
import { loadPluginApp, renderSlot as sdkRenderSlot } from '@get-bb/plugin-sdk/testing/app';
const renderSlot = ((slot: any, props: any, options: any = {}) => sdkRenderSlot(slot, props, { ...options, sdk: { ...options.sdk, threads: { ...options.sdk?.threads, queuedMessages: { list: () => Promise.resolve([]), ...options.sdk?.threads?.queuedMessages }, context: options.sdk?.threads?.context ?? (() => Promise.resolve({ usage: null })) } } })) as typeof sdkRenderSlot;
import { itemSchema, type Item } from './contract';

const item: Item = itemSchema.parse({snoozedUntil:null,failedAt:null,likelyInterim:false,options:null,taskKey:null,
  id: 'ans_one', kind: 'mine', threadId: 'thr_one', projectId: 'pr_one', threadTitle: 'A thread', projectName: 'A project', status: 'answered', question: 'What changed?', questionSeq: 10,
  requestId: null, turnId: null, candidate: null, candidateSeq: null, interim: null, interimSeq: null, answer: 'The answer', answerSeq: 20, answerSource: 'turn', resolveTurnId: null, note: null, readAt: null, pinned: false, dismissedAt: null, threadDeleted: false, createdAt: Date.now(), updatedAt: Date.now(),
});
// Most tests cover the classic conversation; the embedded bb chat has its own test.
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function pickView(slot: { getByRole: (...args: any[]) => HTMLElement }, label: string) {
  fireEvent.click(slot.getByRole('button', { name: /^View:/ }));
  fireEvent.click(slot.getByRole('menuitemradio', { name: new RegExp(`^${label}`) }));
}
// The page's Questions section with one open agent question.
async function questionsSetup(overrides: Record<string, (...args: any[]) => any> = {}, extra: Partial<Item> = {}) {
  localStorage.setItem('bb-plugin-answers:page:questions', 'true');
  const app = await loadPluginApp(() => import('./app'));
  const ask = { ...item, id: 'ans_ask', kind: 'for_me' as const, status: 'open' as const, question: 'Choose?', answer: null, ...extra };
  const slot = renderSlot(app.navPanels[0]!, { subPath: '' }, { rpc: { recipients: () => ({ recipients: [] }), list: (input: unknown) => ({ items: (input as { view: string }).view === 'for_me' ? [ask] : [], nextCursor: null }), counts: () => ({ unread: 0, waiting: 0, forMe: 1, inbox: 0 }), ...overrides } });
  // A question of several parts shows its prompts only in the form, so wait for the card itself.
  await waitFor(() => expect(Array.from(slot.container.querySelectorAll('[data-pending-title]'))
    .some(card => card.getAttribute('data-pending-title') === ask.question)).toBe(true));
  return slot;
}
async function setup(overrides: Record<string, (...args: any[]) => any> = {}) {
  const app = await loadPluginApp(() => import('./app'));
  const list = vi.fn(() => ({ items: [item], nextCursor: null }));
  const markRead = vi.fn(() => ({ ok: true }));
  const { AgentHubPanel } = await import('./app');
  const slot = renderSlot({ component: () => <AgentHubPanel threadId="thr_one" /> }, {}, { rpc: { getPreferences: () => ({showMarkAllRead:true}), pools: () => ({ pools: [] }), list, counts: () => ({ unread: 1, waiting: 0, forMe: 2 }), markRead, ...overrides } });
  pickView(slot, 'History');
  await slot.findByText(overrides.list ? /Quoted passage|What changed\?/ : 'What changed?');
  return { app, slot, list, markRead };
}

describe('Answers app', () => {
  it('keeps a question whose answer waits in the queue out of the thread history until the answer is dispatched', async () => {
    const asked = { ...item, id: 'ans_ask', kind: 'for_me' as const, status: 'replied' as const, question: 'Ship it?', answer: 'Yes', answerSource: 'user' as const, answeredAt: 20, ownerAnswerQueueId: 'q_answer' };
    let current: Item = asked;
    const { slot } = await setup({ list: () => ({ items: [item, current], nextCursor: null }) });
    expect(slot.queryByText('Ship it?')).toBeNull();
    current = { ...asked, ownerAnswerQueueId: null, answeredAt: 30, updatedAt: asked.updatedAt + 1 };
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items']); });
    expect(await slot.findByText('Ship it?')).toBeTruthy();
  });

  it('shows a linked question on an older settled page once the unknown-outcome sweep clears its link, with the first page unchanged', async () => {
    const asked = { ...item, id: 'ans_ask', kind: 'for_me' as const, status: 'replied' as const, question: 'Ship it?', answer: 'Yes', answerSource: 'user' as const, answeredAt: 20, ownerAnswerQueueId: 'q_answer' };
    const middle = { ...item, id: 'ans_middle', question: 'Middle message', createdAt: item.createdAt - 1 };
    let current: Item = asked;
    const pageCalls: Record<string, number> = {};
    const list = vi.fn((input: any) => {
      pageCalls[input.cursor ?? 'first'] = (pageCalls[input.cursor ?? 'first'] ?? 0) + 1;
      return input.cursor === '8|ans_c2' ? { items: [current], nextCursor: null } : input.cursor === '9|ans_c1' ? { items: [middle], nextCursor: '8|ans_c2' } : { items: [item], nextCursor: '9|ans_c1' };
    });
    // Like the server: only the requested links come back, with the live state of the requested questions.
    const queueRowLinks = vi.fn((input: any) => ({ linked: input.ids.filter((id: string) => id === current.ownerAnswerQueueId), replying: false, items: input.itemIds.map((id: string) => ({ id, status: current.status, answeredAt: current.answeredAt, ownerAnswerQueueId: current.ownerAnswerQueueId })) }));
    const { slot } = await setup({ list, queueRowLinks });
    for (const cursor of ['9|ans_c1', '8|ans_c2']) {
      fireEvent.click(await slot.findByRole('button', { name: 'Load earlier' }));
      await waitFor(() => expect(list).toHaveBeenCalledWith(expect.objectContaining({ cursor })));
    }
    await slot.findByText('Middle message');
    await waitFor(() => expect(queueRowLinks).toHaveBeenCalledWith(expect.objectContaining({ ids: ['q_answer'], itemIds: ['ans_ask'] })));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(slot.queryByText('Ship it?')).toBeNull();
    // The sweep clears the link; the row keeps its sort position, so the first page's cursor stays the same and the older page does not refetch.
    current = { ...asked, ownerAnswerQueueId: null, updatedAt: asked.updatedAt + 1 };
    const older = pageCalls['8|ans_c2'];
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items']); });
    expect(await slot.findByText('Ship it?')).toBeTruthy();
    expect(pageCalls['8|ans_c2']).toBe(older);
    expect(list.mock.calls.filter(call => (call[0] as any).cursor === undefined).length).toBeGreaterThan(1);
  });

  it('keeps a pinned question whose answer waits in the queue in Saved', async () => {
    const pinned = { ...item, id: 'ans_pin', kind: 'for_me' as const, status: 'replied' as const, question: 'Pinned question', answer: 'Yes', answerSource: 'user' as const, answeredAt: 20, ownerAnswerQueueId: 'q_answer', pinned: true };
    const list = vi.fn((input: any) => ({ items: input.view === 'saved' ? [pinned] : [item, pinned], nextCursor: null }));
    const { slot } = await setup({ list });
    expect(slot.queryByText('Pinned question')).toBeNull();
    pickView(slot, 'Saved');
    expect(await slot.findByText('Pinned question')).toBeTruthy();
  });

  it('shows inline comment passage and comment without plugin boilerplate', async () => {
    const question = '@short\nContext for @short (resolved by plugin "inline-comments"):\n\nThe user attached this passage from the conversation to their message:\n\n> Quoted passage\n\nTheir comment on it: My comment';
    const { slot } = await setup({ list: () => ({ items: [{ ...item, question }], nextCursor: null }) });
    expect(slot.getByText('Quoted passage')).toBeTruthy();
    expect(slot.getByText('My comment')).toBeTruthy();
    expect(slot.queryByText(/resolved by plugin/)).toBeNull();
  });

  it('a question card in the chat has no link out to the chat it is in, and its More menu has no dismiss entry, which sits with the choices', async () => {
    const { ItemCard } = await import('./app');
    const ask = { ...item, id: 'ans_ask', kind: 'for_me' as const, status: 'open' as const, question: 'Choose?', answer: null };
    const slot = renderSlot({ component: () => <ul><ItemCard item={ask} chat compact /></ul> }, {}, {} as any);
    expect(slot.queryByRole('link', { name: 'Open in chat' })).toBeNull();
    fireEvent.click(slot.getByRole('button', { name: 'More' }));
    expect(slot.queryByRole('menuitem', { name: 'Won’t reply' })).toBeNull();
    const decline = slot.getByRole('button', { name: 'Won’t reply' });
    expect(decline).toBeTruthy();
    expect(decline.className).toContain('border-input');
    expect(decline.className).toContain('text-muted-foreground');
  });

  describe('an answer that quotes its agent question', () => {
    const ask = 'Which layout fits best?\n\nOption A or option B';
    const quoted = (quote: string, note: string) => `> ${quote.split('\n').join('\n> ').replace(/> $/gm, '>')}${note ? `\n\n${note}` : ''}`;
    const render = async (question: string, attachments: Item['attachments'] = []) => {
      const { ItemCard, AskQuestionsContext } = await import('./app');
      const mine = { ...item, id: 'ans_mine', question, answer: null, attachments };
      return renderSlot({ component: () => <AskQuestionsContext.Provider value={[ask]}><ul><ItemCard item={mine} chat /></ul></AskQuestionsContext.Provider> }, {}, {} as any);
    };
    it('shows only the answer when the quote is the conversation’s agent question', async () => {
      const slot = await render(quoted(ask, 'Option B'));
      expect(slot.getByText('Option B')).toBeTruthy();
      expect(slot.queryByText(/Which layout fits best/)).toBeNull();
    });
    it('keeps the quote of an ordinary quote reply', async () => {
      const slot = await render(quoted('Some other passage', 'My note'));
      expect(slot.getByTestId('bb-markdown').textContent).toBe('> Some other passage\n\nMy note');
    });
    it('renders an attachment-only reply without the quote', async () => {
      const slot = await render(quoted(ask, ''), [{ name: 'shot.png', mimeType: 'image/png', size: 1, path: '/tmp/shot.png' } as any]);
      expect(slot.queryByText(/Which layout fits best/)).toBeNull();
      expect(slot.container.textContent).toContain('shot.png');
    });
  });

  it('clamps a long open question like answered questions', async () => {
    const { ItemCard } = await import('./app');
    const longQuestion = [
      'Please choose how to proceed with the next release:',
      '',
      '1. Keep the current layout and adjust only the spacing.',
      '2. Move the summary block above the action buttons so it stays visible.',
      '3. Split the configuration panel into two separate tabs for clarity.',
      '',
      'Let me know which option fits best.',
    ].join('\n');
    const openAsk = { ...item, id: 'ans_long_open', kind: 'for_me' as const, status: 'open' as const, question: longQuestion, answer: null };
    const openSlot = renderSlot({ component: () => <ul><ItemCard item={openAsk} chat compact /></ul> }, {}, {} as any);
    const openBody = openSlot.container.querySelector('[data-agent-body]')!.parentElement!;
    expect(openBody.className).toContain('line-clamp-6');
    expect(openSlot.getByText(/Split the configuration panel/)).toBeTruthy();
    openSlot.unmount();

    const repliedAsk = { ...openAsk, id: 'ans_long_replied', status: 'replied' as const, answer: 'Option 2' };
    const repliedSlot = renderSlot({ component: () => <ul><ItemCard item={repliedAsk} chat /></ul> }, {}, {} as any);
    const repliedBody = repliedSlot.container.querySelector('[data-agent-body]')!.parentElement!;
    expect(repliedBody.className).toContain('line-clamp-6');
  });

  it('shows a labelled Expand/Collapse question button for a clamped question in chat view', async () => {
    const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(120);
    const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(240);
    try {
      const { ItemCard } = await import('./app');
      const openAsk = { ...item, id: 'ans_clamped_open', kind: 'for_me' as const, status: 'open' as const, question: 'Line 1\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6\nLine 7', answer: null };
      const slot = renderSlot({ component: () => <ul><ItemCard item={openAsk} chat compact /></ul> }, {}, {} as any);
      const body = slot.container.querySelector('[data-agent-body]')!.parentElement!;
      const toggle = slot.getByRole('button', { name: 'Expand question' });
      expect(body.className).toContain('line-clamp-6');
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(toggle.hasAttribute('data-preserve-message-top')).toBe(true);
      expect(slot.queryByRole('button', { name: 'Show more' })).toBeNull();

      fireEvent.click(toggle);
      expect(body.className).not.toContain('line-clamp-6');
      const collapse = slot.getByRole('button', { name: 'Collapse question' });
      expect(collapse.getAttribute('aria-expanded')).toBe('true');

      fireEvent.click(collapse);
      expect(body.className).toContain('line-clamp-6');
      expect(slot.getByRole('button', { name: 'Expand question' }).getAttribute('aria-expanded')).toBe('false');
    } finally {
      clientHeight.mockRestore();
      scrollHeight.mockRestore();
    }
  });

  it('offers yes and no in the question\'s language when the agent gave no choices', async () => {
    const { ItemCard } = await import('./app');
    const reply = vi.fn(() => ({ ok: true }));
    const ask = (question: string) => ({ ...item, id: 'ans_ask', kind: 'for_me' as const, status: 'open' as const, question, answer: null, options: null });
    const ru = renderSlot({ component: () => <ul><ItemCard item={ask('Запушить?')} chat compact /></ul> }, {}, { rpc: { reply } } as any);
    expect(ru.getByRole('button', { name: 'Да' })).toBeTruthy(); expect(ru.getByRole('button', { name: 'Нет' })).toBeTruthy();
    ru.unmount();
    const en = renderSlot({ component: () => <ul><ItemCard item={ask('Ship it?')} chat compact /></ul> }, {}, { rpc: { reply } } as any);
    fireEvent.click(en.getByRole('button', { name: 'Yes' }));
    await waitFor(() => expect(reply).toHaveBeenCalledWith(expect.objectContaining({ id: 'ans_ask', text: 'Yes' })));
  });

  it.each([
    ['Проверьте вход и сообщите результат.', 'Готово', 'Не получилось'],
    ['Check sign-in and report the result.', 'Done', "Couldn't do it"],
  ])('sends the completion button for %s', async (question, done, failed) => {
    const slot = await questionsSetup({ reply: () => ({ delivery: 'sent' }) }, { question });
    expect(slot.getByRole('button', { name: failed })).toBeTruthy();
    fireEvent.click(slot.getByRole('button', { name: done }));
    await slot.findByText('Sent');
  });

  it('offers the two alternatives and keeps explicit options ahead of suggestions', async () => {
    const reply = vi.fn(() => ({ delivery: 'sent' }));
    const inferred = await questionsSetup({ reply }, { question: 'Blue or green?' });
    expect(inferred.getByRole('button', { name: 'Blue' })).toBeTruthy();
    fireEvent.click(inferred.getByRole('button', { name: 'green' }));
    await waitFor(() => expect(reply).toHaveBeenCalledWith({ id: 'ans_ask', text: 'green' }));
    inferred.unmount();

    const explicit = await questionsSetup({ reply }, { question: 'Blue or green?', options: ['Red', 'Black'] });
    expect(explicit.getByRole('button', { name: 'Red' })).toBeTruthy();
    expect(explicit.getByRole('button', { name: 'Black' })).toBeTruthy();
    expect(explicit.queryByRole('button', { name: 'Blue' })).toBeNull();
    expect(explicit.queryByRole('textbox', { name: 'Reply text' })).toBeNull();
  });

  it('keeps the reply draft and requires a separate Send after choosing failure', async () => {
    const reply = vi.fn(() => ({ delivery: 'sent' }));
    const slot = await questionsSetup({ reply }, { question: 'Проверьте вход и сообщите результат.' });
    fireEvent.click(slot.getByRole('button', { name: 'Reply' }));
    change(await slot.findByRole('textbox', { name: 'Reply text' }), { target: { value: 'Сайт недоступен.' } });
    const failure = slot.getByRole('button', { name: 'Не получилось' });
    fireEvent.click(failure);
    fireEvent.click(failure);
    expect(reply).not.toHaveBeenCalled();
    const box = slot.getByRole('textbox', { name: 'Reply text' });
    expect(box.textContent).toContain('Не получилось.');
    expect(box.textContent).toContain('Сайт недоступен.');
    expect(box.textContent?.match(/Не получилось\./g)).toHaveLength(1);
    fireEvent.click(slot.getByRole('button', { name: 'Send reply' }));
    await waitFor(() => expect(reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: 'Не получилось.\nСайт недоступен.',
    })));
  });

  it('opens multiple value reply fields without stealing focus and lets Reply collapse a field', async () => {
    const { ItemCard } = await import('./app');
    const ask = { ...item, kind: 'for_me' as const, status: 'open' as const, answer: null };
    const slot = renderSlot({ component: () => <><input aria-label="Outside input" autoFocus /><ul>
      <ItemCard item={{ ...ask, id: 'ans_code', question: 'Сообщите код.' }} chat compact />
      <ItemCard item={{ ...ask, id: 'ans_link', question: 'Send me the link.' }} chat compact />
    </ul></> }, {}, {} as any);
    expect(document.activeElement).toBe(slot.getByRole('textbox', { name: 'Outside input' }));
    expect(slot.getAllByRole('textbox', { name: 'Reply text' })).toHaveLength(2);
    expect(slot.queryByRole('button', { name: /^(yes|no|да|нет)$/i })).toBeNull();
    fireEvent.click(slot.getAllByRole('button', { name: 'Reply' })[0]!);
    expect(slot.getAllByRole('textbox', { name: 'Reply text' })).toHaveLength(1);
  });

  it('names the dismiss action per item and hides it where it does nothing', async () => {
    const waiting = { ...item, id: 'ans_wait', status: 'waiting' as const, answer: null, question: 'Still open' };
    const setDismissed = vi.fn(() => ({ ok: true }));
    const { slot } = await setup({ list: () => ({ items: [item, waiting], nextCursor: null }), setDismissed });
    // In the chat Stop waiting moved from More to the robot that stands for the pending answer.
    for (const more of slot.getAllByRole('button', { name: 'More' })) { fireEvent.click(more); expect(slot.queryByRole('menuitem', { name: 'Stop waiting' })).toBeNull(); fireEvent.click(more); }
    expect(slot.queryByRole('button', { name: 'Done' })).toBeNull();
    fireEvent.click(slot.getByRole('button', { name: 'Waiting for the answer' }));
    fireEvent.click(slot.getByRole('menuitem', { name: 'Stop waiting' }));
    await waitFor(() => expect(setDismissed).toHaveBeenCalledWith({ id: 'ans_wait', dismissed: true }));
  });
  it('opens saved messages from the page\'s Saved section', async () => {
    const app = await loadPluginApp(() => import('./app'));
    const kept = (n: number) => Array.from({ length: n }, (_, i) => ({ ...item, id: `ans_kept${i}`, kind: 'saved', status: 'saved', question: '', answer: `Kept message ${i}` }));
    let saved = kept(1);
    const list = vi.fn((input: any) => ({ items: input.view === 'saved' ? saved.slice(0, input.limit) : [], nextCursor: null }));
    const slot = renderSlot(app.navPanels[0]!, { subPath: '' }, { rpc: { recipients: () => ({ recipients: [] }), list, counts: () => ({ unread: 0, waiting: 0, forMe: 0, inbox: 0 }) } });
    fireEvent.click(slot.getByRole('button', { name: 'Saved' }));
    expect(await slot.findByText('Kept message 0')).toBeTruthy();
    // One saved message needs no search; from two on it shows.
    expect(slot.queryByRole('searchbox', { name: 'Search answers' })).toBeNull();
    slot.unmount(); saved = kept(2);
    const again = renderSlot(app.navPanels[0]!, { subPath: '' }, { rpc: { recipients: () => ({ recipients: [] }), list, counts: () => ({ unread: 0, waiting: 0, forMe: 0, inbox: 0 }) } });
    expect(await again.findByRole('searchbox', { name: 'Search answers' })).toBeTruthy();
    again.unmount(); localStorage.removeItem('bb-plugin-answers:page:saved-tab');
  });
  it('keeps the selected page section after the page is unmounted', async () => {
    const app = await loadPluginApp(() => import('./app'));
    const rpc = { recipients: () => ({ recipients: [] }), list: () => ({ items: [], nextCursor: null }), counts: () => ({ unread: 0, waiting: 0, forMe: 0, inbox: 0 }) };
    const first = renderSlot(app.navPanels[0]!, { subPath: '' }, { rpc });
    expect(first.queryByRole('button', { name: /^View:/ })).toBeNull();
    fireEvent.click(first.getByRole('button', { name: 'Questions' }));
    first.unmount();
    const again = renderSlot(app.navPanels[0]!, { subPath: '' }, { rpc });
    expect(again.getByRole('button', { name: 'Questions' }).getAttribute('aria-pressed')).toBe('true');
    again.unmount();
  });
  it.each([[true, 1], [false, 0]])('reopens the page side panel tab the user left open only on a wide screen (wide: %s)', async (wide, calls) => {
    localStorage.setItem('bb-plugin-answers:page-panel-tab', 'tab-1');
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: wide, media: query }));
    const app = await loadPluginApp(() => import('./app'));
    const selectTab = vi.fn(() => true);
    const slot = renderSlot(app.navPanels[0]!, { subPath: '' }, { rpc: { list: () => ({ items: [], nextCursor: null }), counts: () => ({ unread: 0, waiting: 0, forMe: 0 }) },
      experimental_panel: { selectTab }, experimental_panelTabs: { open: false, selectedKey: null, tabs: [{ key: 'tab-1' } as any] } });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(selectTab).toHaveBeenCalledTimes(calls); expect(localStorage.getItem('bb-plugin-answers:page-panel-tab')).toBe('tab-1');
    slot.unmount(); vi.unstubAllGlobals();
  });
  it.each([
    ['a plain click on a task link', '/plugins/work-board/work-board/task/EXA-1', {}, true, true, true],
    ['a plain click on a plan link', '/plugins/work-board/work-board/task/EXA-1/plan', {}, true, true, true],
    ['a Cmd-click', '/plugins/work-board/work-board/task/EXA-1', { metaKey: true }, true, true, false],
    ['a click on a phone', '/plugins/work-board/work-board/task/EXA-1', {}, false, true, false],
    ['a click when the panel declines', '/plugins/work-board/work-board/task/EXA-1', {}, true, false, false],
    ['a click on another link', '/plugins/work-board/work-board', {}, true, true, false],
  ])('opens the page Work Board tab on %s only when bb navigation cannot do better', async (_, href, keys, wide, accepted, opened) => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: wide, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
    const app = await loadPluginApp(() => import('./app'));
    const openTab = vi.fn(() => accepted);
    const slot = renderSlot(app.navPanels[0]!, { subPath: '' }, { rpc: { list: () => ({ items: [], nextCursor: null }), counts: () => ({ unread: 0, waiting: 0, forMe: 0 }) }, experimental_panel: { openTab, selectTab: () => true } });
    const link = document.createElement('a'); link.href = href; link.textContent = 'EXA-1';
    (await slot.findByRole('button', { name: 'Questions' })).closest('section')!.append(link);
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...keys });
    link.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(opened);
    if (opened || !accepted) expect(openTab).toHaveBeenCalledWith(expect.objectContaining({ tab: { id: 'work-board', context: { kind: 'nav-panel', panelId: 'agent-hub' }, availability: 'fixed' } }));
    else expect(openTab).not.toHaveBeenCalled();
    slot.unmount(); vi.unstubAllGlobals();
  });
  it('closes a side panel bb restored on a narrow screen', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query }));
    const app = await loadPluginApp(() => import('./app'));
    const close = vi.fn(() => true);
    const slot = renderSlot(app.navPanels[0]!, { subPath: '' }, { rpc: { list: () => ({ items: [], nextCursor: null }), counts: () => ({ unread: 0, waiting: 0, forMe: 0 }) },
      experimental_panel: { close, selectTab: () => true }, experimental_panelTabs: { open: true, selectedKey: 'tab-1', tabs: [{ key: 'tab-1' } as any] } });
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    slot.unmount(); vi.unstubAllGlobals();
  });
  it('registers navigation, thread tab and message action and renders the inbox', async () => {
    const { app, slot, list } = await setup();
    expect(app.navPanels[0]).toMatchObject({ title: 'Agent Hub', icon: 'agent-hub/hub' });
    expect(app.tabs[0]).toMatchObject({ title: 'My questions', context: { kind: 'thread' }, availability: 'fixed' });
    expect(app.messageActions.find(action => action.id === 'save')).toMatchObject({ title: 'Save to Agent Hub' });
    expect(slot.getByText('The answer')).toBeTruthy();
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ view: 'all', threadId: 'thr_one', limit: 50 }));
    pickView(slot, 'Awaiting answer');
    await waitFor(() => expect(list).toHaveBeenCalledWith(expect.objectContaining({ view: 'waiting' })));
  });
  it('still marks a thread tab row read once it is scrolled past, a rule only the Inbox chat leaves', async () => {
    const zero = { top:0, bottom:0, left:0, right:0, width:0, height:0 } as DOMRect;
    // The row ends above the top of the scroll area: scrolled past, never in view.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) { return this.classList.contains('overflow-auto') ? { ...zero, top:500, bottom:1000 } as DOMRect : this instanceof HTMLLIElement && this.closest('[aria-label=Answers]') ? { ...zero, top:-300, bottom:-100, height:200 } as DOMRect : zero; });
    const { markRead } = await setup();
    await waitFor(() => expect(markRead).toHaveBeenCalledWith({ ids: ['ans_one'] }));
  });
  it('marks an item or all items read, with no link out of the chat it is already in', async () => {
    const { slot, markRead } = await setup();
    fireEvent.click(slot.getByRole('button', { name: 'Mark read' }));
    await waitFor(() => expect(markRead).toHaveBeenCalledWith({ ids: ['ans_one'] }));
    expect(slot.queryByRole('link', { name: 'Open in chat' })).toBeNull();
    pickView(slot, 'Unread'); fireEvent.click(slot.getByRole('button', { name: 'Mark all read' }));
    await waitFor(() => expect(markRead).toHaveBeenCalledWith({ all: true, threadId: 'thr_one' }));
  });
  it('disables replies while sending and reports queued delivery', async () => {
    let resolve!: (value: { delivery: string }) => void;
    const reply = vi.fn(() => new Promise(done => { resolve = done; }));
    const slot = await questionsSetup({ reply }, { question: 'Continue?' });
    fireEvent.click(slot.getByRole('button', { name: 'Reply' }));
    change(slot.getByRole('textbox', { name: 'Reply text' }), { target: { value: 'More details please' } });
    fireEvent.click(slot.getByRole('button', { name: 'Send reply' }));
    await waitFor(() => expect((slot.getByRole('button', { name: 'Send reply' }) as HTMLButtonElement).disabled).toBe(true));
    expect((slot.getByRole('button', { name: 'Reply' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(slot.getByRole('textbox', { name: 'Reply text' }), { key: 'Enter', metaKey: true });
    expect(reply).toHaveBeenCalledTimes(1);
    await act(async () => { resolve({ delivery: 'queued' }); });
    expect(await slot.findByText('Queued')).toBeTruthy();
  });
  it('preserves a failed reply and never automatically retries', async () => {
    const reply = vi.fn(() => { throw new Error('Connection lost'); });
    const slot = await questionsSetup({ reply }, { question: 'Continue?' });
    fireEvent.click(slot.getByRole('button', { name: 'Reply' }));
    const text = slot.getByRole('textbox', { name: 'Reply text' }) as HTMLTextAreaElement;
    change(text, { target: { value: 'My reply' } });
    fireEvent.keyDown(text, { key: 'Enter', metaKey: true });
    expect(await slot.findByRole('alert')).toHaveProperty('textContent', expect.stringContaining('Delivery uncertain'));
    expect(text.textContent).toBe('My reply');
    expect(reply).toHaveBeenCalledTimes(1);
  });
});

it('loads the next cursor and refreshes through the items tag', async () => {
  const list = vi.fn((input: { cursor?: string }) => input.cursor ? { items: [{ ...item, id: 'ans_two', question: 'Next question' }], nextCursor: null } : { items: [item], nextCursor: '1|ans_one' });
  const { slot } = await setup({ list });
  fireEvent.click(slot.getByRole('button', { name: 'Load earlier' }));
  expect(await slot.findByText('Next question')).toBeTruthy();
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ cursor: '1|ans_one' }));
  const calls = list.mock.calls.length;
  await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items']); });
  await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(calls));
});

it('shows the badge sum and clears a zero badge on counts invalidation', async () => {
  const app = await loadPluginApp(() => import('./app'));
  const useBadge = app.navPanels[0]!.experimental_useBadge!;
  function Badge() { const badge = useBadge(); return <span>{badge?.count ?? 'No badge'}</span>; }
  let counts = { unread: 2, waiting: 5, forMe: 3, inbox: 5 };
  const slot = renderSlot({ ...app.navPanels[0]!, component: Badge }, { subPath: '' }, { rpc: { counts: () => counts } });
  expect(await slot.findByText('5')).toBeTruthy();
  counts = { unread: 0, waiting: 5, forMe: 0, inbox: 0 };
  await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:counts']); });
  expect(await slot.findByText('No badge')).toBeTruthy();
});

it('marks current visible thread failures on the nav badge', async () => {
  const app = await loadPluginApp(() => import('./app'));
  const useBadge = app.navPanels[0]!.experimental_useBadge!;
  function Badge() { const badge = useBadge(); return <span data-tone={badge?.tone}>{badge?.label}</span>; }
  const threads = [
    { id:'thr_example_parent', status:'idle', archivedAt:null },
    { id:'thr_failed', parentThreadId:'thr_example_parent', status:'error', archivedAt:null },
    { id:'thr_failed', parentThreadId:'thr_example_parent', status:'error', archivedAt:null },
    { id:'thr_hidden', status:'error', archivedAt:null, isHidden:true },
    { id:'thr_archived', status:'error', archivedAt:1 },
    { id:'thr_recovered', status:'idle', archivedAt:null },
  ];
  const slot = renderSlot({ ...app.navPanels[0]!, component: Badge }, { subPath: '' }, {
    rpc: { counts: () => ({ unread:2, waiting:0, forMe:0, inbox:2 }) }, sidebarThreads: { threads, projects:[] },
  } as any);
  expect((await slot.findByText('1 failed thread, 2 unread answers and questions for you')).getAttribute('data-tone')).toBe('critical');
});

it('saves selected message text using its message sequence', async () => {
  const { experimental_makePanelController } = await import('@get-bb/plugin-sdk/testing');
  const app = await loadPluginApp(() => import('./app'));
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, result: { id: 'ans_saved', created:true } }) }));
  vi.stubGlobal('fetch', fetch);
  await app.messageActions.find(action => action.id === 'save')!.run({ threadId: item.threadId, message: { id: 'msg_one', threadId: item.threadId, role: 'assistant', text: 'Full message', sourceSeqEnd: 25, experimental_messageSeq: 20 }, selectedText: 'Selected text', composer: null, experimental_panel: experimental_makePanelController() });
  expect(fetch).toHaveBeenCalledWith('/api/v1/plugins/agent-hub/rpc/save', expect.objectContaining({ body: JSON.stringify({ threadId: item.threadId, seq: 20, role: 'assistant', text: 'Selected text' }) }));
});

const recipient = { threadId: item.threadId, threadTitle: 'Recipient', projectId: item.projectId, projectName: 'Project', unread: 1, lastAt: Date.now(), preview: 'Preview' };
async function inboxSetup(overrides: Record<string, (...args: any[]) => any> = {}) {
  const app = await loadPluginApp(() => import('./app'));
  const markThreadRead = vi.fn(() => ({ ok: true }));
  const slot = renderSlot(app.navPanels[0]!, { subPath: '' }, { rpc: {
    recipients: () => ({ recipients: [recipient] }), markThreadRead, list: () => ({ items: [item], nextCursor: null }), ...overrides,
  } });
  await slot.findByRole('listbox', { name: 'Recipients' }); await within(slot.getByRole('listbox', { name: 'Recipients' })).findAllByRole('option');
  fireEvent.click(within(slot.getByRole('listbox', { name: 'Recipients' })).getAllByRole('option')[0]!);
  await slot.findByText('The answer');
  return { slot, markThreadRead };
}
it('defaults to Inbox, marks the recipient read, retains selection and rebuilds loaded history after refresh', async () => {
  let updated = false;
  const older = { ...item, id: 'ans_older', question: 'Old deferred', answer: null, status: 'deferred' };
  const list = vi.fn((input: { cursor?: string }) => input.cursor ? { items: [{ ...older, answer: updated ? 'Resolved old answer' : null }], nextCursor: null } : { items: updated ? [{ ...item, id: 'ans_new', question: 'New question' }, item] : [item], nextCursor: updated ? '2|ans_one' : '1|ans_one' });
  const { slot, markThreadRead } = await inboxSetup({ list });
  expect(markThreadRead).not.toHaveBeenCalled();
  expect(slot.getByText('New').closest('li')!.nextElementSibling!.textContent).toContain('The answer');
  expect(within(slot.getByRole('listbox', { name: 'Recipients' })).getByRole('option').getAttribute('aria-selected')).toBe('true');
  fireEvent.click(slot.getByRole('button', { name: 'Load earlier' }));
  await slot.findByText('Old deferred');
  expect(slot.getAllByRole('listitem')[0]!.textContent).toContain('Old deferred');
  updated = true;
  await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items']); });
  await slot.findByText('Resolved old answer');
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ cursor: '2|ans_one' }));
  expect(slot.getAllByText('What changed?')).toHaveLength(1);
});
it('marks a conversation message read once its end reaches the screen, with no timer', async () => {
  const markRead = vi.fn(() => ({ ok: true }));
  const { slot } = await inboxSetup({ markRead });
  const card = slot.getByText('The answer').closest('li')!, root = card.closest<HTMLElement>('.overflow-auto')!;
  let cardTop = 0; // the card is 2000px tall, the scroll area 500px
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return (this === card ? { top: cardTop, bottom: cardTop + 2000, height: 2000 } : { top: 0, bottom: 500, height: 500 }) as DOMRect;
  });
  vi.useFakeTimers();
  try {
    const scrollTo = (top: number) => act(() => { cardTop = top; fireEvent.scroll(root); vi.advanceTimersByTime(50); });
    scrollTo(-1500);
    expect(markRead).not.toHaveBeenCalled(); // the open position has not settled yet
    act(() => { cardTop = 0; fireEvent.pointerDown(root); }); // touching the list settles it
    scrollTo(0); act(() => { vi.advanceTimersByTime(60000); });
    scrollTo(-1400);
    expect(markRead).not.toHaveBeenCalled(); // the end is still below the screen
    scrollTo(-1500);
  } finally { vi.useRealTimers(); }
  await waitFor(() => expect(markRead).toHaveBeenCalledWith({ ids: [item.id] }));
});
it('shows a double check on a read answer and a dot on an unread one', async () => {
  const { slot } = await inboxSetup({ list: () => ({ items: [{ ...item, id: 'ans_read', question: 'Read one', answer: 'Read answer', readAt: Date.now() }, item], nextCursor: null }) });
  expect(slot.getByRole('img', { name: /^Read / })).toBeTruthy();
  expect(slot.getAllByLabelText('Unread')).toHaveLength(1);
});
it('keeps the quote popup under its selection when the chat moves it (new messages, a selection in the composer stack)', async () => {
  const { slot } = await inboxSetup({});
  const body = slot.getByText('The answer').closest('[data-agent-body]')!;
  const range = document.createRange(); range.selectNodeContents(body);
  let bottom = 30;
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [{ left: 20, top: bottom - 10, bottom, width: 50, height: 10 }] });
  vi.spyOn(window, 'getSelection').mockReturnValue({ rangeCount: 1, isCollapsed: false, getRangeAt: () => range } as any);
  fireEvent.mouseUp(body); fireEvent.click(slot.getByRole('button', { name: 'Comment' }));
  const dialog = slot.getByRole('dialog', { name: 'Quote reply' });
  // jsdom has no height, so the popup flips above the selection (its top edge 6px over it).
  expect(dialog.style.top).toBe('14px');
  bottom = 130; fireEvent.scroll(dialog.closest('.overflow-auto')!);
  await waitFor(() => expect(dialog.style.top).toBe('114px'));
});
it('does not follow a new message to the bottom while a quote popup is open', async () => {
  let fresh = false, height = 1000;
  const tops = new WeakMap<Element, number>();
  const spies = [
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500),
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return tops.get(this) ?? 0; }),
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { tops.set(this, value); }),
  ];
  try {
    const { slot } = await inboxSetup({ list: () => ({ items: fresh ? [{ ...item, id: 'ans_new', question: 'Newer', answer: 'Newer answer', createdAt: item.createdAt + 1, answeredAt: (item.answeredAt ?? item.createdAt) + 1 }, item] : [item], nextCursor: null }) });
    const view = slot.getByText('The answer').closest('.overflow-auto') as HTMLElement;
    fireEvent.wheel(view); tops.set(view, 500); fireEvent.scroll(view); // the reader is at the bottom
    await new Promise(resolve => setTimeout(resolve, 50));
    const body = slot.getByText('The answer').closest('[data-agent-body]')!, range = document.createRange(); range.selectNodeContents(body);
    Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [{ left: 20, top: 20, bottom: 30, width: 50, height: 10 }] });
    vi.spyOn(window, 'getSelection').mockReturnValue({ rangeCount: 1, isCollapsed: false, getRangeAt: () => range } as any);
    fireEvent.mouseUp(body); fireEvent.click(slot.getByRole('button', { name: 'Comment' })); expect(slot.getByRole('dialog', { name: 'Quote reply' })).toBeTruthy();
    fresh = true; height = 1600;
    await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items']); });
    await slot.findByText('Newer answer');
    expect(tops.get(view)).toBe(500);
  } finally { spies.forEach(spy => spy.mockRestore()); }
});
it('snapshots a quote draft through focus and refresh; Add to reply pool opens the pool tab', async () => {
  const poolAdd = vi.fn(() => ({ id: 'pool_new' }));
  const { slot } = await inboxSetup({ poolAdd });
  const body = slot.getByText('The answer').closest('[data-agent-body]')!;
  const range = document.createRange(); range.selectNodeContents(body);
  Object.defineProperty(range, 'getClientRects', { value: () => [{ left: 20, bottom: 30, width: 50, height: 10 }] });
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [{ left: 20, bottom: 30, width: 50, height: 10 }] });
  vi.spyOn(window, 'getSelection').mockReturnValue({ rangeCount: 1, isCollapsed: false, getRangeAt: () => range } as any);
  fireEvent.mouseUp(body); fireEvent.click(slot.getByRole('button', { name: 'Comment' }));
  const text = slot.getByRole('textbox', { name: 'Quote reply text' }) as HTMLTextAreaElement;
  fireEvent.focus(text); change(text, { target: { value: 'Snapshot note' } });
  await act(async () => { await slot.behavior.experimental_invalidateRpc(['answers:items']); });
  expect(text.textContent).toBe('Snapshot note');
  const dialog = within(slot.getByRole('dialog', { name: 'Quote reply' }));
  fireEvent.blur(text, { relatedTarget: dialog.getByRole('button', { name: 'More send options' }) });
  fireEvent.click(dialog.getByRole('button', { name: 'More send options' }));
  fireEvent.click(slot.getByRole('menuitem', { name: 'Add to reply pool' }));
  await waitFor(() => expect(poolAdd).toHaveBeenCalledWith({ threadId: item.threadId, itemId: item.id, quote: 'The answer', quoteSeq: 20, note: 'Snapshot note' }));
  await waitFor(() => expect(slot.queryByRole('dialog')).toBeNull());
});
it('keeps the bottom composer mounted while the quote popup is open', async () => {
  const { slot } = await inboxSetup();
  const bottom = slot.getByRole('textbox', { name: 'Send message' });
  const body = slot.getByText('The answer').closest('[data-agent-body]')!;
  const range = document.createRange(); range.selectNodeContents(body);
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => ({ left: 20, bottom: 30 }) });
  vi.spyOn(window, 'getSelection').mockReturnValue({ rangeCount: 1, isCollapsed: false, getRangeAt: () => range } as any);
  fireEvent.mouseUp(body); fireEvent.click(slot.getByRole('button', { name: 'Comment' }));
  expect(slot.getByRole('textbox', { name: 'Send message' })).toBe(bottom);
  expect(document.activeElement).toBe(slot.getByRole('textbox', { name: 'Quote reply text' }));
  fireEvent.keyDown(slot.getByRole('textbox', { name: 'Quote reply text' }), { key: 'Escape' });
  expect(slot.getByRole('textbox', { name: 'Send message' })).toBe(bottom);
});

it.each(['Escape', 'outside'])('closes quote draft on %s', async mode => {
  const { slot } = await inboxSetup();
  const body = slot.getByText('The answer').closest('[data-agent-body]')!;
  const range = document.createRange(); range.selectNodeContents(body);
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => ({ left: 20, bottom: 30 }) });
  vi.spyOn(window, 'getSelection').mockReturnValue({ rangeCount: 1, isCollapsed: false, getRangeAt: () => range } as any);
  fireEvent.mouseUp(body); fireEvent.click(slot.getByRole('button', { name: 'Comment' }));
  const text = slot.getByRole('textbox', { name: 'Quote reply text' });
  if (mode === 'Escape') fireEvent.keyDown(text, { key: 'Escape' }); else fireEvent.blur(text, { relatedTarget: slot.getByRole('button', { name: 'Chats' }) });
  expect(slot.queryByRole('dialog')).toBeNull();
});
it.each([false, true])('Send all awaits dirty saves (failure=%s)', async failure => {
  const app = await loadPluginApp(() => import('./app'));
  let resolve!: (value: any) => void, reject!: (reason: Error) => void;
  const poolUpdate = vi.fn(() => new Promise((yes, no) => { resolve = yes; reject = no; }));
  const poolSend = vi.fn(() => ({ delivery: 'sent', sent: 1, keptEdited: 1 }));
  const entry = { id: 'pool_one', threadId: item.threadId, quote: 'Quote', quoteSeq: 20, itemId: item.id, note: '', attachments: [], revision: 0, createdAt: 1, updatedAt: 1 };
  const { Pools } = await import('./inbox');
  const slot = renderSlot({ component: Pools }, {}, { rpc: { pools: () => ({ pools: [{ threadId: item.threadId, threadTitle: 'Pool thread', projectId: null, entries: [entry] }] }), poolUpdate, poolSend } });
  const note = await slot.findByRole('textbox', { name: 'Pool note' });
  change(note, { target: { value: 'Dirty note' } });
  fireEvent.click(slot.getByRole('button', { name: 'Send all' }));
  await waitFor(() => expect(poolUpdate).toHaveBeenCalledWith({ id: 'pool_one', note: 'Dirty note', attachments: [], revision: 0 }));
  expect(poolSend).not.toHaveBeenCalled();
  expect((slot.getByRole('button', { name: 'Sending…' }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => { if (failure) reject(new Error('stale revision')); else resolve({ revision: 1 }); });
  if (failure) { expect(poolSend).not.toHaveBeenCalled(); expect(note.textContent).toBe('Dirty note'); }
  else { await waitFor(() => expect(poolSend).toHaveBeenCalled()); expect(await slot.findByText('Sent — 1 edited entries were not sent')).toBeTruthy(); }
});
it('reads the thread tab oldest first', async () => {
  const { AgentHubPanel } = await import('./app');
  const older = { ...item, id: 'ans_old', question: 'Older question', createdAt: 1 }, newer = { ...item, id: 'ans_new', question: 'Newer question', createdAt: 2 };
  const slot = renderSlot({ component: () => <AgentHubPanel threadId="thr_one" /> }, {}, { rpc: { pools: () => ({ pools: [] }), list: () => ({ items: [newer, older], nextCursor: null }) } });
  await slot.findByText('Newer question');
  const text = slot.getByRole('list', { name: 'Answers' }).textContent!;
  expect(text.indexOf('Older question')).toBeLessThan(text.indexOf('Newer question'));
  expect(slot.getByText('New').closest('li')!.nextElementSibling!.textContent).toContain('Older question');
  expect(slot.getAllByLabelText('Unread')).toHaveLength(2);
  expect(slot.queryByRole('button', { name: 'Reply' })).toBeNull();
  expect(slot.getByRole('list', { name: 'Answers' }).className).toContain('divide-y');
  expect(slot.getByRole('list', { name: 'Answers' }).closest('section')!.className).toContain('bg-background');
  fireEvent.click(slot.getByRole('button', { name: /^View:/ }));
  expect(slot.queryByRole('menuitemradio', { name: /^Asked of you/ })).toBeNull();
});
it('adds selected chat text to the thread pool and opens My questions', async () => {
  const { experimental_makePanelController } = await import('@get-bb/plugin-sdk/testing');
  const app = await loadPluginApp(() => import('./app'));
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, result: { id: 'pool_added' } }) }));
  vi.stubGlobal('fetch', fetch); const openTab = vi.fn(() => true);
  await app.messageActions.find(action => action.id === 'pool')!.run({ threadId: item.threadId, message: { id: 'msg_one', threadId: item.threadId, role: 'assistant', text: 'Full', sourceSeqEnd: 25, experimental_messageSeq: 20 }, selectedText: 'Selected', composer: null, experimental_panel: experimental_makePanelController({ openTab }) });
  expect(fetch).toHaveBeenCalledWith('/api/v1/plugins/agent-hub/rpc/poolAdd', expect.objectContaining({ body: JSON.stringify({ threadId: item.threadId, quote: 'Selected', quoteSeq: 20 }) }));
  expect(openTab).toHaveBeenCalledWith({ tab: { id: 'my-questions', context: { kind: 'thread' }, availability: 'fixed' } });
});
it('sends a chat comment as a quoted message to the thread and cancels on Esc', async () => {
  const app = await loadPluginApp(() => import('./app'));
  let composer!: ReturnType<typeof useComposer>;
  const send = vi.fn(async () => ({}));
  const Overlay = app.appOverlays.find(overlay => overlay.id === 'chat-comment')!.component;
  const slot = renderSlot({ component: () => { composer = useComposer(); return <Overlay />; } }, {}, { composer: { text: 'Existing', scope: { kind: 'thread', threadId: item.threadId } }, rpc: { sendChat: send } } as any);
  const action = app.messageActions.find(action => action.id === 'comment')!;
  const context = { threadId: item.threadId, message: { id: 'msg_one', threadId: item.threadId, role: 'assistant' as const, text: 'Full', sourceSeqEnd: 25, experimental_messageSeq: 20 }, selectedText: 'First\nSecond', composer, experimental_panel: {} as any };
  act(() => { void action.run(context); });
  const note = slot.getByRole('textbox', { name: 'Comment text' });
  change(note, { target: { value: 'My comment' } });
  fireEvent.keyDown(note, { key: 'Enter' });
  await waitFor(() => expect(send).toHaveBeenCalledWith({ threadId: item.threadId, mode: 'queue', input: [{ type: 'text', text: '> First\n> Second\n\nMy comment', mentions: [] }] }));
  await waitFor(() => expect(slot.queryByRole('dialog')).toBeNull());
  expect(slot.inspection.composer.text).toBe('Existing');
  act(() => { void action.run(context); });
  fireEvent.keyDown(slot.getByRole('textbox', { name: 'Comment text' }), { key: 'Escape' });
  expect(slot.queryByRole('dialog')).toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
});

it('adds a chat comment to the thread reply pool', async () => {
  const app = await loadPluginApp(() => import('./app'));
  let composer!: ReturnType<typeof useComposer>;
  const poolAdd = vi.fn(() => ({ id: 'pool_one' })), send = vi.fn();
  const Overlay = app.appOverlays.find(overlay => overlay.id === 'chat-comment')!.component;
  const slot = renderSlot({ component: () => { composer = useComposer(); return <Overlay />; } }, {}, { composer: { text: '', scope: { kind: 'thread', threadId: item.threadId } }, rpc: { poolAdd }, sdk: { threads: { send } } } as any);
  const context = { threadId: item.threadId, message: { id: 'msg_one', threadId: item.threadId, role: 'assistant' as const, text: 'Full', sourceSeqEnd: 25, experimental_messageSeq: 20 }, selectedText: 'Quoted part', composer, experimental_panel: {} as any };
  act(() => { void app.messageActions.find(action => action.id === 'comment')!.run(context); });
  expect((slot.getByRole('button', { name: 'Send comment' }) as HTMLButtonElement).disabled).toBe(true);
  expect((slot.getByRole('button', { name: 'More send options' }) as HTMLButtonElement).disabled).toBe(false);
  change(slot.getByRole('textbox', { name: 'Comment text' }), { target: { value: 'Pool note' } });
  fireEvent.click(slot.getByRole('button', { name: 'More send options' }));
  fireEvent.click(slot.getByRole('menuitem', { name: 'Add to reply pool' }));
  await waitFor(() => expect(poolAdd).toHaveBeenCalledWith({ threadId: item.threadId, quote: 'Quoted part', quoteSeq: 20, note: 'Pool note' }));
  await waitFor(() => expect(slot.queryByRole('dialog')).toBeNull());
  expect(send).not.toHaveBeenCalled();
});

it('sends the snapshot to its original recipient after switching recipients', async () => {
  const quoteReply = vi.fn(() => ({ delivery: 'sent' }));
  const recipients = vi.fn((input: { selected?: string }) => ({ recipients: [recipient, { ...recipient, threadId: 'thr_two', threadTitle: 'Second recipient' }].filter(r => r.unread || r.threadId === input.selected) }));
  const { slot } = await inboxSetup({ recipients, quoteReply });
  const body = slot.getByText('The answer').closest('[data-agent-body]')!;
  const range = document.createRange(); range.selectNodeContents(body);
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [{ left: 10, bottom: 50, width: 30, height: 10 }] });
  vi.spyOn(window, 'getSelection').mockReturnValue({ rangeCount: 1, isCollapsed: false, getRangeAt: () => range } as any);
  fireEvent.mouseUp(body); fireEvent.click(slot.getByRole('button', { name: 'Comment' }));
  change(slot.getByRole('textbox', { name: 'Quote reply text' }), { target: { value: 'Immediate note' } });
  fireEvent.pointerDown(within(slot.getByRole('listbox', { name: 'Recipients' })).getAllByRole('option')[1]!);
  fireEvent.click(within(slot.getByRole('listbox', { name: 'Recipients' })).getAllByRole('option')[1]!);
  expect(slot.getByRole('dialog')).toBeTruthy();
  fireEvent.click(slot.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(quoteReply).toHaveBeenCalledWith({ threadId: item.threadId, itemId: item.id, quote: 'The answer', text: 'Immediate note' }));
  await waitFor(() => expect(slot.queryByRole('dialog')).toBeNull());
});
it('shows a sent quote reply in the conversation at once, before the thread events are ingested', async () => {
  const quoteReply = vi.fn(() => ({ delivery: 'sent' }));
  const { slot } = await inboxSetup({ quoteReply });
  const body = slot.getByText('The answer').closest('[data-agent-body]')!;
  const range = document.createRange(); range.selectNodeContents(body);
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [{ left: 10, bottom: 50, width: 30, height: 10 }] });
  vi.spyOn(window, 'getSelection').mockReturnValue({ rangeCount: 1, isCollapsed: false, getRangeAt: () => range } as any);
  fireEvent.mouseUp(body); fireEvent.click(slot.getByRole('button', { name: 'Comment' }));
  change(slot.getByRole('textbox', { name: 'Quote reply text' }), { target: { value: 'Quick note' } });
  fireEvent.click(slot.getByRole('button', { name: 'Send' }));
  const bubble = await waitFor(() => slot.getByRole('list', { name: 'Sending' }));
  expect(bubble.textContent).toContain('Quick note');
  expect(bubble.textContent).toContain('The answer');
});
it('renders stacked pools and preserves notes on uncertain delivery', async () => {
  const { Pools } = await import('./inbox');
  await loadPluginApp(() => import('./app'));
  const entry = { id: 'pool_one', threadId: item.threadId, quote: 'Quote', quoteSeq: 20, itemId: item.id, note: 'Saved note', attachments: [], revision: 2, createdAt: 1, updatedAt: 1 };
  const poolSend = vi.fn(() => { throw new Error('connection lost'); });
  const slot = renderSlot({ component: Pools }, {}, { rpc: { pools: () => ({ pools: [
    { threadId: item.threadId, threadTitle: 'First pool', projectId: null, entries: [entry] },
    { threadId: 'thr_two', threadTitle: 'Second pool', projectId: null, entries: [{ ...entry, id: 'pool_two', threadId: 'thr_two' }] },
  ] }), poolSend } });
  await slot.findByText('First pool'); expect(slot.getByText('Second pool')).toBeTruthy();
  fireEvent.click(slot.getAllByRole('button', { name: 'Send all' })[0]!);
  await slot.findByText(/Delivery uncertain/);
  expect(slot.getAllByRole('textbox', { name: 'Pool note' })[0].textContent).toBe('Saved note');
  expect(poolSend).toHaveBeenCalledTimes(1);
});

it('uses the attention predicate for failed, snoozed and dismissed items', async () => {
  const { isUnread } = await import('./app');
  expect(isUnread({ ...item, status: 'waiting', failedAt: 1 })).toBe(true);
  expect(isUnread({ ...item, snoozedUntil: Date.now() + 1000 })).toBe(false);
  expect(isUnread({ ...item, dismissedAt: 1 })).toBe(false);
});
it('offers interim actions and retry', async () => {
  const keepWaiting = vi.fn(() => ({ ok: true })), retryTurn = vi.fn(() => ({ ok: true }));
  const { slot } = await setup({ list: () => ({ items: [{ ...item, likelyInterim: true }, { ...item, id: 'ans_fail', question: 'Failed question?', status: 'waiting', answer: null, failedAt: 1 }], nextCursor: null }), keepWaiting, retryTurn });
  fireEvent.click(slot.getByRole('button', { name: 'Keep waiting' }));
  await waitFor(() => expect(keepWaiting).toHaveBeenCalledWith({ id: item.id }));
  fireEvent.click(slot.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(retryTurn).toHaveBeenCalledWith({ id: 'ans_fail' }));
});
it('offers quick replies on agent questions in the Questions section', async () => {
  const reply = vi.fn(() => ({ delivery: 'sent' }));
  const slot = await questionsSetup({ reply }, { options: ['Yes', 'No'], recommended: 'Yes', recommendReason: 'Cheaper' });
  expect(slot.getByText('Cheaper')).toBeTruthy();
  fireEvent.click(slot.getByRole('button', { name: 'Yes (recommended)' }));
  await waitFor(() => expect(reply).toHaveBeenCalledWith({ id: 'ans_ask', text: 'Yes' }));
});
it('marks a question filed from the agent\'s reply text as asked in chat, closed as not a question from beside its choices', async () => {
  const setDismissed = vi.fn(() => ({ ok: true }));
  const slot = await questionsSetup({ setDismissed }, { chatAsked: true });
  expect(slot.getByText('Asked in chat')).toBeTruthy();
  fireEvent.click(slot.getByRole('button', { name: 'More' }));
  await slot.findByRole('menuitem', { name: 'Save' });
  expect(slot.queryByRole('menuitem', { name: 'Not a question' })).toBeNull();
  const decline = slot.getByRole('button', { name: 'Not a question' });
  expect(decline.className).toContain('border-input');
  expect(decline.className).toContain('text-muted-foreground');
  fireEvent.click(decline);
  await waitFor(() => expect(setDismissed).toHaveBeenCalledWith({ id: 'ans_ask', dismissed: true }));
});
it('answers a composite question with checkboxes in one reply', async () => {
  const reply = vi.fn(() => ({ delivery: 'sent' }));
  const questions = [{ id: 'q1', prompt: 'Colors?', shortLabel: 'Colors', options: [{ value: 'Red', label: 'Red' }, { value: 'Blue', label: 'Blue' }], multiSelect: true, allowFreeText: true, required: true },
    { id: 'q2', prompt: 'Size?', options: [{ value: 'S', label: 'S' }, { value: 'L', label: 'L' }], multiSelect: false, allowFreeText: true, required: true }];
  const slot = await questionsSetup({ reply }, { questions });
  expect(slot.queryByRole('button', { name: 'Cancel' })).toBeNull();
  fireEvent.click(slot.getByRole('button', { name: /Red/ })); fireEvent.click(slot.getByRole('button', { name: /Blue/ }));
  fireEvent.click(slot.getByRole('button', { name: 'Next' }));
  fireEvent.click(await slot.findByRole('button', { name: /^L/ }));
  fireEvent.click(slot.getByRole('button', { name: 'Submit answer' }));
  await waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
  expect(reply).toHaveBeenCalledWith({ id: 'ans_ask', text: '1. Colors — Red; Blue\n2. Size? — L' });
});
it('labels a question the agent withdrew and shows its reason', async () => {
  const slot = await questionsSetup({}, { dismissedAt: 5, answerSource: 'agent', note: 'Found it in the docs' });
  expect(slot.getByText('Withdrawn')).toBeTruthy();
  expect(slot.getByText('Found it in the docs')).toBeTruthy();
  expect(slot.queryByRole('button', { name: 'Won’t reply' })).toBeNull();
});
it('shows undo after bulk read and calls undoRead', async () => {
  const undoRead = vi.fn(() => ({ ok: true, count: 2 }));
  const { slot } = await setup({ markRead: () => ({ ok: true, batch: 'batch-one', count: 2 }), undoRead });
  pickView(slot, 'Unread'); fireEvent.click(slot.getByRole('button', { name: 'Mark all read' }));
  expect(await slot.findByText(/Marked 2 read/)).toBeTruthy();
  fireEvent.click(slot.getByRole('button', { name: 'Undo' }));
  await waitFor(() => expect(undoRead).toHaveBeenCalledWith({ batch: 'batch-one' }));
});
it('marks grouped members read and acts on the last member', async () => {
  const { ItemCard } = await import('./app');
  const markRead = vi.fn(() => ({ ok: true })), setPinned = vi.fn(() => ({ ok: true }));
  const last = { ...item, id: 'ans_last', question: 'And this?' };
  const slot = renderSlot({ component: () => <ul><ItemCard item={item} members={[item, last]} /></ul> }, {}, { rpc: { markRead, setPinned } });
  fireEvent.click(slot.getByRole('button', { name: 'Mark read' }));
  await waitFor(() => expect(markRead).toHaveBeenCalledWith({ ids: [item.id, last.id] }));
  fireEvent.click(slot.getByRole('button', { name: 'More' })); fireEvent.click(slot.getByRole('menuitem', { name: 'Save' }));
  await waitFor(() => expect(setPinned).toHaveBeenCalledWith({ id: last.id, pinned: true }));
});
it('renders each member’s image and file attachments in its own bubble', async () => {
  const { ItemCard } = await import('./app');
  vi.stubGlobal('URL', {createObjectURL:vi.fn(()=>'blob:attachment'),revokeObjectURL:vi.fn()});
  const read = vi.fn(async ({path}:{path:string}) => ({bytes:new Uint8Array([1]),mimeType:path.endsWith('.png')?'image/png':'application/pdf',sizeBytes:1}));
  const first = {...item,attachments:[{type:'localImage' as const,path:'photo.png',name:'photo.png'}]};
  const second = {...item,id:'ans_file',question:'File question',attachments:[{type:'localFile' as const,path:'notes.pdf',name:'notes.pdf'}]};
  const slot = renderSlot({component:()=> <ul><ItemCard item={first} members={[first,second]} /></ul>},{},{rpc:{workBoardProjects:()=>({available:false,projects:[]})},sdk:{projects:{attachments:{read}}}});
  expect(await slot.findByRole('img',{name:'photo.png'})).toBeTruthy();
  const link = slot.getByRole('link',{name:'notes.pdf'});
  expect(link.getAttribute('download')).toBe('notes.pdf');
  expect(link.closest('.rounded-xl')?.textContent).toContain('File question');
  fireEvent.click(slot.getByRole('button',{name:'photo.png'}));
  expect(slot.getAllByRole('img',{name:'photo.png'})).toHaveLength(2);
  expect(read).toHaveBeenCalledTimes(1);
});
it('keeps one box for an attached picture while it loads, once loaded and when it cannot be read', async () => {
  const { ItemCard } = await import('./app');
  vi.stubGlobal('URL', {createObjectURL:vi.fn(()=>'blob:attachment'),revokeObjectURL:vi.fn()});
  const file = {bytes:new Uint8Array([1]),mimeType:'image/png',sizeBytes:1};
  let load = () => {};
  const read = vi.fn(({path}:{path:string}) => path === 'gone.png' ? Promise.reject(new Error('missing')) : new Promise<typeof file>(done => { load = () => done(file); }));
  const attachments = ['photo.png','gone.png'].map(path => ({type:'localImage' as const,path,name:path}));
  const slot = renderSlot({component:()=> <ul><ItemCard item={{...item,attachments}} /></ul>},{},{rpc:{workBoardProjects:()=>({available:false,projects:[]})},sdk:{projects:{attachments:{read}}}});
  const photo = slot.getByRole('button',{name:'photo.png'}), gone = slot.getByRole('button',{name:'gone.png'}), box = photo.className;
  expect(box).toContain('h-48 w-64 max-w-full');
  expect(photo.textContent).toBe('photo.png');
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  load();
  expect(await slot.findByRole('img',{name:'photo.png'})).toBeTruthy();
  expect(photo.className).toBe(box);
  expect(gone.className).toBe(box);
  expect(gone.textContent).toBe('gone.png');
});
it('opens My questions with a saved notice and detects a dedupe hit', async () => {
  const { experimental_makePanelController } = await import('@get-bb/plugin-sdk/testing');
  const { app, slot } = await setup();
  const openTab = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, result: { id: 'ans_saved', created: false } }) })));
  await app.messageActions.find(action => action.id === 'save')!.run({ threadId: item.threadId, message: { id: 'msg_one', threadId: item.threadId, role: 'assistant', text: 'Full message', sourceSeqEnd: 25, experimental_messageSeq: 20 }, selectedText: undefined, composer: null, experimental_panel: experimental_makePanelController({ openTab }) });
  expect(await slot.findByText(/Already in Saved/)).toBeTruthy();
  expect(openTab).toHaveBeenCalledWith({ tab: { id: 'my-questions', context: { kind: 'thread' }, availability: 'fixed' } });
});
it('snoozes for the four local menu deadlines', async () => {
  const { ItemCard } = await import('./app');
  const snooze = vi.fn((_input: any) => ({ ok: true }));
  const slot = renderSlot({ component: () => <ul><ItemCard item={item} /></ul> }, {}, { rpc: { snooze } });
  for (const label of ['In 1 hour', 'This evening', 'Tomorrow 9:00', 'Next Monday 9:00']) {
    fireEvent.click(slot.getByRole('button', { name: 'More' }));
    fireEvent.click(slot.getByRole('menuitem', { name: 'Remind later' }));
    fireEvent.click(slot.getByRole('menuitem', { name: label }));
  }
  await waitFor(() => expect(snooze).toHaveBeenCalledTimes(4));
  for (const [index, call] of snooze.mock.calls.entries()) expect(call[0].until).toBeGreaterThan(Date.now() + (index === 0 ? 0 : 1000));
});
it('renders thread mentions in user questions through bb markdown', async () => {
  const { slot } = await setup({ list: () => ({ items: [item, { ...item, id: 'ans_mention', question: 'Send @thread:thr_abc123 the rules\nnow' }], nextCursor: null }) });
  // bb's renderer makes the mention a chip inside the message, whose line break stays.
  expect((await slot.findAllByTestId('bb-markdown')).map(node => node.textContent)).toContain('Send @thread:thr_abc123 the rules\nnow');
});
it('shows a pasted bb thread link as that thread\'s mention pill', async () => {
  const { slot } = await setup({ list: () => ({ items: [item, { ...item, id: 'ans_link', question: 'See http://127.0.0.1:38886/projects/proj_x/threads/thr_abc123 please' }], nextCursor: null }) });
  await waitFor(() => expect(slot.getAllByTestId('bb-markdown').map(node => node.textContent)).toContain('See @thread:thr_abc123 please'));
  expect(slot.container.textContent).not.toContain('127.0.0.1');
});
it('links task keys of known Work Board projects in user questions', async () => {
  const { slot } = await setup({ workBoardProjects: () => ({ available: true, projects: [{ id: 'p', name: 'Acme', prefix: 'ACM' }] }), list: () => ({ items: [item, { ...item, id: 'ans_task', question: 'See ACM-5, not GPT-6 or XACM-7, and [ACM-9](/plugins/work-board/work-board/task/ACM-9)' }], nextCursor: null }) });
  await waitFor(() => expect(slot.getAllByTestId('bb-markdown').map(node => node.textContent)).toContain('See [ACM-5](/plugins/work-board/work-board/task/ACM-5), not GPT-6 or XACM-7, and [ACM-9](/plugins/work-board/work-board/task/ACM-9)'));
});
it('links task keys of connected Work Board projects in an agent question, but not in code or an existing link', async () => {
  const { ItemCard } = await import('./app');
  const question = 'Approve EXA-12, not `EXA-13`, [EXA-14 notes](/plugins/work-board/work-board/task/EXA-14/plan), GPT-5 or UTF-8.';
  const ask = { ...item, id: 'ans_ask', kind: 'for_me' as const, status: 'open' as const, question, answer: null };
  const slot = renderSlot({ component: () => <ul><ItemCard item={ask} chat compact /></ul> }, {}, { rpc: { workBoardProjects: () => ({ available: true, projects: [{ id: 'p', name: 'Example', prefix: 'EXA' }] }) } });
  await waitFor(() => expect(slot.container.querySelector('[data-agent-body] [data-testid="bb-markdown"]')?.textContent).toBe('Approve [EXA-12](/plugins/work-board/work-board/task/EXA-12), not `EXA-13`, [EXA-14 notes](/plugins/work-board/work-board/task/EXA-14/plan), GPT-5 or UTF-8.'));
});
it('shows the walking robot instead of the waiting label', async () => {
  const { slot } = await setup({ list: () => ({ items: [{ ...item, status: 'waiting', answer: null }], nextCursor: null }) });
  await waitFor(() => expect(slot.getByRole('img', { name: 'Waiting for the answer' })).toBeTruthy());
  expect(slot.queryByText('waiting', { selector: ':not(.sr-only)' })).toBeNull();
});
it('embeds bb\u2019s chat for the selected conversation and marks it read', async () => {
  const app = await loadPluginApp(() => import('./app'));
  const markThreadRead = vi.fn(() => ({ ok: true, batch: 'b', count: 1 }));
  const slot = renderSlot(app.navPanels[0]!, { subPath: '' }, { rpc: { getPreferences: () => ({ chatMode: 'bb' }), recipients: () => ({ recipients: [{ threadId: 'thr_one', threadTitle: 'One', projectId: 'p', projectName: 'P', unread: 1, lastAt: 1, preview: 'x' }] }), list: () => ({ items: [], nextCursor: null }), counts: () => ({ unread: 1, waiting: 0, forMe: 0 }), markThreadRead } });
  fireEvent.click(await slot.findByRole('option'));
  const chat = await slot.findByTestId('bb-thread-chat');
  expect(chat.getAttribute('data-thread-id')).toBe('thr_one');
  expect(chat.getAttribute('data-variant')).toBe('full');
  await waitFor(() => expect(markThreadRead).toHaveBeenCalledWith({ threadId: 'thr_one' }));
});
it('keeps Reply on agent questions in the thread side panel', async () => {
  const { AgentHubPanel } = await import('./app');
  const ask = { ...item, id: 'ans_ask', kind: 'for_me' as const, status: 'replied' as const, question: 'Pick one?', answer: 'B' }, open = { ...ask, id: 'ans_open', status: 'open' as const, question: 'Still open?', answer: null };
  const slot = renderSlot({ component: () => <AgentHubPanel threadId="thr_one" /> }, {}, { rpc: { pools: () => ({ pools: [] }), list: () => ({ items: [open, ask, item], nextCursor: null }) } });
  await slot.findByText('Pick one?');
  expect(slot.getAllByRole('button', { name: 'Reply' })).toHaveLength(1);
  expect(slot.queryByText('Still open?')).toBeNull();
});

it('shows an answered agent question above the owner\'s quoting answer without a divider between them', async () => {
  const { AgentHubPanel } = await import('./app');
  const ask = { ...item, id: 'ans_ask', kind: 'for_me' as const, status: 'replied' as const, question: 'Ship it today?', answer: 'Yes', answerSeq: null, createdAt: 10, answeredAt: 105 };
  const mine = { ...item, id: 'ans_mine', status: 'waiting' as const, question: '> Ship it today?\n\nYes', answer: null, answerSeq: null, createdAt: 100, answeredAt: null };
  const slot = renderSlot({ component: () => <AgentHubPanel threadId="thr_one" /> }, {}, { rpc: { pools: () => ({ pools: [] }), list: () => ({ items: [mine, ask], nextCursor: null }) } });
  await slot.findByText('Ship it today?');
  const rows = Array.from(document.querySelectorAll('ul[aria-label="Answers"] > li[data-item-id]'));
  expect(rows.map(row => row.getAttribute('data-item-id'))).toEqual(['ans_ask', 'ans_mine']);
  expect(rows[0]!.hasAttribute('data-paired')).toBe(false);
  expect(rows[1]!.hasAttribute('data-paired')).toBe(true);
  expect(rows[1]!.className).toContain('pt-0');
  // divide-y draws its line under a row; the list drops the one above the paired answer.
  expect(document.querySelector('ul[aria-label="Answers"]')!.className).toContain('[&>:has(+[data-paired])]:border-b-0');
});

it('pool note Enter sends its entry after saving; Shift+Enter does not', async () => {
  const { Pools } = await import('./inbox');
  const poolUpdate = vi.fn(() => ({ revision: 1 }));
  const poolSend = vi.fn(() => ({ delivery: 'sent', sent: 1, keptEdited: 0 }));
  const entries = ['one', 'two'].map((id, index) => ({ id, threadId: item.threadId, quote: id, quoteSeq: 20, itemId: item.id, note: '', attachments: [], revision: 0, createdAt: index, updatedAt: index }));
  const slot = renderSlot({ component: Pools }, {}, { rpc: { pools: () => ({ pools: [{ threadId: item.threadId, threadTitle: 'Pool thread', projectId: null, entries }] }), poolUpdate, poolSend } });
  const [first, second] = await slot.findAllByRole('textbox', { name: 'Pool note' });
  fireEvent.keyDown(second!, { key: 'Enter', shiftKey: true });
  expect(poolSend).not.toHaveBeenCalled();
  change(first!, { target: { value: 'Dirty' } });
  fireEvent.keyDown(first!, { key: 'Enter' });
  await waitFor(() => expect(poolUpdate).toHaveBeenCalledWith({ id: 'one', note: 'Dirty', attachments: [], revision: 0 }));
  await waitFor(() => expect(poolSend).toHaveBeenCalledWith({ threadId: item.threadId, ids: ['one'] }));
});
it('passes per-entry steer and removes through composer actions', async () => {
  const { Pools } = await import('./inbox');
  const entry = { id: 'pool_one', threadId: item.threadId, quote: 'Quote', quoteSeq: 20, itemId: item.id, note: 'Ready', attachments: [], revision: 0, createdAt: 1, updatedAt: 1 };
  const poolSend = vi.fn(() => ({ delivery: 'sent', sent: 1, keptEdited: 0 }));
  const poolRemove = vi.fn(() => ({ ok: true }));
  const slot = renderSlot({ component: Pools }, {}, { rpc: { pools: () => ({ pools: [{ threadId: item.threadId, threadTitle: 'Pool thread', projectId: 'pr_one', entries: [entry] }] }), poolSend, poolRemove } });
  await slot.findByRole('textbox', { name: 'Pool note' });
  fireEvent.click(slot.getAllByRole('button', { name: 'More send options' })[0]!);
  fireEvent.click(slot.getByRole('menuitem', { name: 'Steer' }));
  await waitFor(() => expect(poolSend).toHaveBeenCalledWith({ threadId: item.threadId, ids: ['pool_one'], send: { mode: 'steer' } }));
  fireEvent.click(slot.getByRole('button', { name: 'Remove' }));
  await waitFor(() => expect(poolRemove).toHaveBeenCalledWith({ id: 'pool_one' }));
});
it('persists attachments added to a pool entry', async () => {
  const { Pools } = await import('./inbox');
  const entry = { id: 'pool_one', threadId: item.threadId, quote: '', quoteSeq: null, itemId: null, note: 'Ready', attachments: [], revision: 0, createdAt: 1, updatedAt: 1 };
  const poolUpdate = vi.fn(() => ({ revision: 1 }));
  const upload = vi.fn(async () => ({ type: 'localFile', path: 'file.txt', name: 'file.txt' }));
  const slot = renderSlot({ component: Pools }, {}, { rpc: { pools: () => ({ pools: [{ threadId: item.threadId, threadTitle: 'Pool thread', projectId: 'pr_one', entries: [entry] }] }), poolUpdate }, sdk: { projects: { attachments: { upload } } } } as any);
  await slot.findByRole('textbox', { name: 'Pool note' });
  change(slot.container.querySelector('input[type="file"]')!, { target: { files: [new File(['data'], 'file.txt', { type: 'text/plain' })] } });
  await waitFor(() => expect(poolUpdate).toHaveBeenCalledWith({ id: 'pool_one', note: 'Ready', attachments: [{ type: 'localFile', path: 'file.txt', name: 'file.txt' }], revision: 0 }), { timeout: 2000 });
});
it('splits quote lines from plain text in user messages', async () => {
  const { quoteSegments } = await import('./app');
  expect(quoteSegments('> 1. **Bold**\n\nMy note\n\n> 2. Next\n> line')).toEqual([{ quote:true, text:'1. **Bold**' }, { quote:false, text:'My note' }, { quote:true, text:'2. Next\nline' }]);
  expect(quoteSegments('plain only')).toEqual([{ quote:false, text:'plain only' }]);
});
it.each([
  ['the owner\'s words after a quote they replied to', '> **Tasks / Work Board** | No\n\nCan we ask @thread:thr_a?\n\n> more', 'Can we ask @thread:thr_a?'],
  ['a quote alone, without its marks', '> **Tasks / Work Board** | No', 'Tasks / Work Board | No'],
  ['a nested quote', '> > deep *quote*', 'deep quote'],
  ['emphasis, code and strike-through', '**bold**, __strong__, *em*, _it_, `code` and ~~old~~ but snake_case_name', 'bold, strong, em, it, code and old but snake_case_name'],
  ['links, mentions, thread links and task keys kept for UserText', 'see [docs](https://x.y), @thread:thr_b#msg=4, https://bb.local/threads/thr_c and ANS-12', 'see [docs](https://x.y), @thread:thr_b#msg=4, https://bb.local/threads/thr_c and ANS-12'],
  ['a heading', '## Title here', 'Title here'],
  ['a bullet', '- first point\n- second', 'first point'],
  ['a numbered item', '3) third', 'third'],
  ['a code fence', '```ts\nconst a = 1;\n```', 'const a = 1;'],
  ['the first non-empty line', '\n\n  first line  \nsecond', 'first line'],
  ['an inline comment', 'Context for @short (resolved by plugin "inline-comments"):\n\nThe user attached this passage from the conversation to their message:\n\n> Quoted passage\n\nTheir comment on it: My **comment**', 'My comment'],
  ['own words next to an inline comment', 'Look here @short\nContext for @short (resolved by plugin "inline-comments"):\n\nThe user attached this passage from the conversation to their message:\n\n> Quoted passage\n\nTheir comment on it: My comment', 'Look here'],
  ['nothing but attachments', '', ''],
])('echoes %s', async (_, text, expected) => {
  const { echoLine } = await import('./app');
  expect(echoLine(text)).toBe(expected);
});

it('debounces history search queries', async () => {
  const { slot, list } = await setup();
  list.mockClear();
  const search = slot.getByRole('searchbox', { name:'Search answers' });
  fireEvent.change(search, { target:{ value:'fir' } });
  fireEvent.change(search, { target:{ value:'first' } });
  expect(list).not.toHaveBeenCalledWith(expect.objectContaining({ query:'fir' }));
  await waitFor(() => expect(list).toHaveBeenCalledWith(expect.objectContaining({ query:'first' })));
  expect(list).not.toHaveBeenCalledWith(expect.objectContaining({ query:'fir' }));
});

it('reads file attachments only on download', async () => {
  const { ItemCard } = await import('./app');
  vi.stubGlobal('URL', { createObjectURL:vi.fn(() => 'blob:file'), revokeObjectURL:vi.fn() });
  const read = vi.fn(async () => ({ bytes:new Uint8Array([1]), mimeType:'application/pdf' }));
  const file = { ...item, attachments:[{ type:'localFile' as const, path:'notes.pdf', name:'notes.pdf' }] };
  const slot = renderSlot({ component:() => <ul><ItemCard item={file} /></ul> }, {}, { rpc:{ workBoardProjects:() => ({ available:false, projects:[] }) }, sdk:{ projects:{ attachments:{ read } } } } as any);
  const link = slot.getByRole('link', { name:'notes.pdf' });
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(link);
  await waitFor(() => expect(read).toHaveBeenCalledOnce());
});

const pendingThread = (id: string, title: string) => ({ id, title, displayTitle: title, projectId: 'pr_one', providerId: 'codex', parentThreadId: null, parentNotifications: 'all', archivedAt: null, pinnedAt: null, sectionId: null, isUnread: false, status: 'active', runtimeStatus: 'active', queuedWork: 'none', hasPendingInteraction: true, indicator: 'none', activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: false }, environment: { id: 'env', path: '/x' } });
const userQuestion = (threadId: string, prompt: string, createdAt: number) => ({ id: `i_${threadId}`, threadId, status: 'pending', createdAt, payload: { kind: 'user_question', questions: [{ id: 'q1', prompt, shortLabel: 'Choice', required: true, multiSelect: false, allowFreeText: false, options: [{ value: 'a', label: 'Alpha' }] }] } });
function renderQuestions(AgentHubPanel: (props: { threadId?: string }) => any, threadId?: string) {
  const rows: Record<string, unknown[]> = { thr_a: [userQuestion('thr_a', 'First?', 3)], thr_b: [userQuestion('thr_b', 'Second?', 1)] };
  const ask = { ...item, id: 'ans_ask', kind: 'for_me' as const, status: 'open' as const, threadId: 'thr_c', threadTitle: 'Third thread', question: 'Pick one?', answer: null, createdAt: 2 };
  const list = vi.fn(({ view }: { view: string }) => ({ items: view === 'for_me' ? [ask] : [], nextCursor: null }));
  const interactions = vi.fn(({ threadId }: { threadId: string }) => Promise.resolve(rows[threadId] ?? []));
  return Object.assign(renderSlot({ component: () => <AgentHubPanel threadId={threadId} /> }, {}, { rpc: { recipients: () => ({ recipients: [] }), pools: () => ({ pools: [] }), list, counts: () => ({ unread: 0, waiting: 0, forMe: 1, inbox: 1 }) },
    sdk: { threads: { interactions: { list: interactions }, stop: () => Promise.resolve({}) } }, sidebarThreads: { threads: [pendingThread('thr_a', 'Alpha thread'), pendingThread('thr_b', 'Beta thread')], projects: [{ id: 'pr_one', name: 'Project one' }] } } as any), { interactions });
}
it('stacks pending questions from every thread, oldest first, and switches back to chats', async () => {
  const { AgentHubPanel } = await import('./app');
  const slot = renderQuestions(AgentHubPanel);
  const toggle = slot.getByRole('button', { name: /^Questions/ }), chats = slot.getByRole('button', { name: 'Chats' });
  expect(chats.getAttribute('aria-pressed')).toBe('true');
  expect(await within(toggle).findByLabelText('3 pending')).toBeTruthy();
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-pressed')).toBe('true');
  expect(localStorage.getItem('bb-plugin-answers:page:questions')).toBe('true');
  await slot.findAllByText('Second?'); await slot.findAllByText('First?'); await slot.findByText('Pick one?');
  const cards = slot.getAllByRole('region').filter(node => node.className.includes('shadow-lift'));
  expect(cards.map(card => card.getAttribute('aria-label'))).toEqual(['Beta thread', 'Third thread', 'Alpha thread']);
  expect(within(cards[0]!).getByRole('link', { name: 'Open thread' }).getAttribute('href')).toBe('/plugins/agent-hub/agent-hub?thread=thr_b');
  expect(within(cards[0]!).getByText(/Project one/)).toBeTruthy();
  expect(within(cards[0]!).getByTitle('codex')).toBeTruthy();
  expect(within(cards[1]!).getByRole('button', { name: 'Reply' })).toBeTruthy();
  expect(slot.queryByRole('listbox', { name: 'Recipients' })).toBeNull();
  fireEvent.click(chats);
  expect(toggle.getAttribute('aria-pressed')).toBe('false');
  expect(await slot.findByRole('listbox', { name: 'Recipients' })).toBeTruthy();
  expect(slot.queryByText('Second?')).toBeNull();
});
it('opens a question\'s conversation in Answers: from the Questions section in place, from a ?thread= link on load', async () => {
  const { AgentHubPanel } = await import('./app');
  localStorage.setItem('bb-plugin-answers:page:questions', 'true');
  const slot = renderQuestions(AgentHubPanel);
  await slot.findByText('Pick one?');
  fireEvent.click(slot.getAllByRole('link', { name: 'Open thread' })[0]!);
  expect(await slot.findByRole('listbox', { name: 'Recipients' })).toBeTruthy();
  expect(localStorage.getItem('bb-plugin-answers:page:selected')).toBe('"thr_b"');
  slot.unmount(); localStorage.setItem('bb-plugin-answers:page:questions', 'true');
  window.history.replaceState(null, '', '/plugins/agent-hub/agent-hub?thread=thr_c');
  const again = renderQuestions(AgentHubPanel);
  expect(await again.findByRole('listbox', { name: 'Recipients' })).toBeTruthy();
  expect(localStorage.getItem('bb-plugin-answers:page:selected')).toBe('"thr_c"'); expect(window.location.search).toBe('');
});
it('keeps the thread tab on its views, without the Questions section', async () => {
  const { AgentHubPanel } = await import('./app');
  const slot = renderQuestions(AgentHubPanel, 'thr_one');
  expect(slot.getByRole('button', { name: /^View:/ })).toBeTruthy();
  expect(slot.queryByRole('button', { name: /^Questions/ })).toBeNull();
});
it('opens the Questions section for a stored Asked of you view and shows the empty state', async () => {
  localStorage.setItem('bb-plugin-answers:page:view', JSON.stringify('for_me'));
  const { AgentHubPanel } = await import('./app');
  const slot = renderSlot({ component: () => <AgentHubPanel /> }, {}, { rpc: { recipients: () => ({ recipients: [] }), list: () => ({ items: [], nextCursor: null }), counts: () => ({ unread: 0, waiting: 0, forMe: 0, inbox: 0 }) } });
  expect(slot.getByRole('button', { name: 'Questions' }).getAttribute('aria-pressed')).toBe('true');
  expect(await slot.findByText('No questions for you')).toBeTruthy();
});

describe('thread composer banner', () => {
  const ask = { ...item, id: 'ans_ask', kind: 'for_me' as const, status: 'open' as const, question: 'Choose?', answer: null, options: ['A', 'B'], recommended: 'B' };
  const render = async (items: Item[]) => {
    const { ComposerQuestions } = await import('./app');
    const list = vi.fn(() => ({ items, nextCursor: null }));
    return { list, slot: renderSlot({ component: ComposerQuestions }, {}, { composer: { text: '', scope: { kind: 'thread', threadId: 'thr_one' } }, rpc: { list } } as any) };
  };
  it('renders nothing without open questions', async () => {
    const { slot, list } = await render([{ ...ask, status: 'replied' as const }]);
    await waitFor(() => expect(list).toHaveBeenCalledWith(expect.objectContaining({ view: 'for_me', threadId: 'thr_one' })));
    expect(slot.container.querySelector('[data-testid="bb-collapsible-stack-card"]')).toBeNull();
  });
  it('shows the thread\'s open questions oldest first, open from the start', async () => {
    const { slot } = await render([{ ...ask, id: 'ans_new', question: 'Newer?', createdAt: 2 }, { ...ask, createdAt: 1 }]);
    const card = await slot.findByRole('region', { name: 'Questions for you' });
    expect(within(card).getByText('Questions for you')).toBeTruthy(); expect(within(card).getByText('2')).toBeTruthy();
    const text = card.textContent!; expect(text.indexOf('Choose?')).toBeLessThan(text.indexOf('Newer?'));
    expect(within(card).getAllByRole('button', { name: /^B/ })[0]!.className).not.toBe(within(card).getAllByRole('button', { name: /^A/ })[0]!.className);
  });
});
it('does not read the global For me list in a thread tab', async () => {
  const { list } = await setup();
  expect(list.mock.calls.some(call => (call as any[])[0]?.view === 'for_me')).toBe(false);
});
it('marks an item read without re-fetching the list, which the server invalidation already refreshes', async () => {
  const { slot, list, markRead } = await setup();
  const before = list.mock.calls.length;
  fireEvent.click(slot.getByRole('button', { name: 'Mark read' }));
  await waitFor(() => expect(markRead).toHaveBeenCalled());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(list.mock.calls.length).toBe(before);
});
it('fetches each pending thread once for the Questions section and refetches only the thread it answered', async () => {
  const { AgentHubPanel } = await import('./app');
  localStorage.setItem('bb-plugin-answers:page:questions', 'true');
  const slot = renderQuestions(AgentHubPanel);
  await slot.findAllByText('Second?'); await slot.findAllByText('First?');
  expect(slot.interactions).toHaveBeenCalledTimes(2);
  fireEvent.click(within(slot.getAllByRole('region', { name: 'Beta thread' })[0]!).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(slot.interactions).toHaveBeenCalledTimes(3));
  expect(slot.interactions).toHaveBeenLastCalledWith({ threadId: 'thr_b' });
});
it('stops refetching an older thread-tab page once it has loaded', async () => {
  const { AgentHubPanel } = await import('./app');
  const list = vi.fn((input: any) => input.cursor ? { items: [], nextCursor: null } : { items: [item], nextCursor: '1|ans_older' });
  const slot = renderSlot({ component: () => <AgentHubPanel threadId="thr_one" /> }, {}, { rpc: { getPreferences: () => ({showMarkAllRead:true}), pools: () => ({ pools: [] }), list, counts: () => ({ unread: 0, waiting: 0, forMe: 0, inbox: 0 }) } });
  await slot.findByText('What changed?');
  fireEvent.click(slot.getByRole('button', { name: 'Load earlier' }));
  await waitFor(() => expect(list).toHaveBeenCalledWith(expect.objectContaining({ cursor: '1|ans_older' })));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  const before = list.mock.calls.length;
  await slot.experimental_invalidateRpc(['answers:items']);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  // Only the newest page refetches; the loaded older page is no longer re-fetched on every tick.
  expect(list.mock.calls.slice(before).map(call => (call as any[])[0].cursor)).toEqual([undefined]);
});

it('shows a query error only once it outlasts a plugin restart', async () => {
  const { renderHook } = await import('@testing-library/react');
  const { useSteadyError } = await import('./app');
  vi.useFakeTimers();
  try {
    const { result, rerender } = renderHook(({ error }: { error: Error | null }) => useSteadyError(error), { initialProps: { error: new Error('down') as Error | null } });
    act(() => { vi.advanceTimersByTime(2000); }); expect(result.current).toBeNull();
    rerender({ error: null }); act(() => { vi.advanceTimersByTime(5000); }); expect(result.current).toBeNull();
    rerender({ error: new Error('still down') }); act(() => { vi.advanceTimersByTime(3000); }); expect(result.current?.message).toBe('still down');
  } finally { vi.useRealTimers(); }
});

it('catches a UI crash, shows its message and logs it to the plugin server', async () => {
  const { render } = await import('@testing-library/react');
  const { CrashGuard } = await import('./app');
  const fetchMock = vi.fn(async () => new Response('{"ok":true,"result":{"ok":true}}'));
  vi.stubGlobal('fetch', fetchMock); const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const Boom = () => { throw new Error('bad attachment'); };
    const view = render(<CrashGuard where="page"><Boom /></CrashGuard>);
    expect(view.getByRole('alert').textContent).toContain('Agent Hub crashed: bad attachment');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/v1/plugins/agent-hub/rpc/logClientError'); expect(JSON.parse(String(init.body))).toMatchObject({ where: 'page', message: 'bad attachment' });
  } finally { vi.unstubAllGlobals(); quiet.mockRestore(); }
});

it('loads earlier messages when the top comes into view, with a spinner instead of a button', async () => {
  const { render } = await import('@testing-library/react');
  const { EarlierLoader } = await import('./app');
  let fire: (() => void) | undefined;
  vi.stubGlobal('IntersectionObserver', class { constructor(cb: (entries: { isIntersecting: boolean }[]) => void) { fire = () => cb([{ isIntersecting: true }]); } observe() {} disconnect() {} });
  try {
    const onLoad = vi.fn();
    const view = render(<EarlierLoader loading={false} onLoad={onLoad} />);
    expect(view.queryByRole('button')).toBeNull(); fire!(); expect(onLoad).toHaveBeenCalledOnce();
    view.rerender(<EarlierLoader loading onLoad={onLoad} />); expect(view.getByLabelText('Loading earlier messages')).toBeTruthy();
  } finally { vi.unstubAllGlobals(); }
});

it('shows a finished work duration only on a chat answer with a turn', async () => {
  const { ItemCard } = await import('./app');
  const answered = { ...item, turnId: 'finished-log', createdAt: 1000, answeredAt: 812000 };
  const options = { rpc: { pools: () => ({ pools: [] }) } };
  const slot = renderSlot({ component: () => <ItemCard item={answered} chat /> }, {}, options);
  expect(slot.getByRole('button', { name: /Worked for 13m 31s/ }).getAttribute('aria-expanded')).toBe('false');
  slot.unmount();
  const list = renderSlot({ component: () => <ItemCard item={answered} /> }, {}, options);
  expect(list.queryByRole('button', { name: /Worked for/ })).toBeNull(); list.unmount();
  const unknown = renderSlot({ component: () => <ItemCard item={{ ...answered, turnId: null }} chat /> }, {}, options);
  expect(unknown.queryByRole('button', { name: /Worked for/ })).toBeNull(); unknown.unmount();
  const asked = renderSlot({ component: () => <ItemCard item={{ ...answered, kind: 'for_me', status: 'replied', answer: 'Yes', answerSource: 'user' }} chat /> }, {}, options);
  expect(asked.queryByRole('button', { name: /Worked for/ })).toBeNull();
});

it.each(['deferred', 'answered'] as const)('renders the interim reply once when %s', async status => {
  const { ItemCard } = await import('./app');
  const slot = renderSlot({ component: ItemCard }, { item: { ...item, status, interim: 'Shared interim fragment', interimSeq: 15, answer: status === 'answered' ? 'Final reply' : null }, chat: true });
  expect(slot.getAllByText('Shared interim fragment')).toHaveLength(1);
  if (status === 'answered') expect(slot.getByText('Final reply')).toBeTruthy();
});

it('shows a deadline and compact default on an open question',async()=>{
 const slot=await questionsSetup({}, {deadlineAt:Date.now()+2*3600000,recommended:'A'});
 expect(slot.getByText('Due in 2h · default: A')).toBeTruthy();
});
it('puts blocking questions first in the Questions section',async()=>{
 const normal={...item,id:'ans_n',kind:'for_me',status:'open',question:'Choose?',createdAt:1}, blocking={...normal,id:'ans_b',question:'Blocking?',urgency:'blocking',createdAt:2};
 const slot=await questionsSetup({list:()=>({items:[normal,blocking],nextCursor:null})});
 const text=slot.container.textContent!;expect(text.indexOf('Blocking?')).toBeLessThan(text.indexOf('Choose?'));expect(slot.getByText('Blocking')).toBeTruthy();
});

it('saves an attachment through the host file API', async () => {
  const { ItemCard } = await import('./app');
  const saveFile = vi.mocked(experimental_saveFile); saveFile.mockClear();
  const slot = renderSlot({ component: () => <ItemCard item={{ ...item, attachments: [{ type: 'localFile', path: 'notes.txt', name: 'notes.txt' }] }} chat /> }, {}, {
    sdk: { projects: { attachments: { read: async () => ({ bytes: new Uint8Array([65]), mimeType: 'text/plain', sizeBytes: 1 }) } } },
  });
  fireEvent.click(slot.getByRole('link', { name: 'notes.txt' }));
  await waitFor(() => expect(saveFile).toHaveBeenCalledWith({ fileName: 'notes.txt', blob: expect.any(Blob) }));
});

it('truncates a long attachment name inside its chip and keeps the full name in a tooltip', async () => {
  const { ItemCard } = await import('./app');
  const name = 'a-very-long-attachment-file-name-without-any-spaces-that-would-run-past-a-phone-screen.txt';
  const slot = renderSlot({ component: () => <ItemCard item={{ ...item, attachments: [{ type: 'localFile', path: name, name }] }} chat /> }, {});
  const label = slot.getByTitle(name);
  expect(label.className.split(' ')).toContain('truncate');
  expect(slot.getByRole('link', { name }).className.split(' ')).toEqual(expect.arrayContaining(['min-w-0', 'max-w-full']));
});

it('copies the agent Markdown and its message link from separate icons', async () => {
  const { ItemCard } = await import('./app');
  const slot = renderSlot({ component: () => <ItemCard item={{ ...item, threadId: 'thr_example', projectId: 'proj_example', answerSeq: 12 }} chat /> }, {});
  fireEvent.click(slot.getAllByRole('button', { name: 'Copy' }).at(-1)!);
  await slot.findByRole('button', { name: 'Copied' });
  expect(slot.inspection.experimental_clipboardWrites).toContainEqual({ text: 'The answer' });
  fireEvent.click(slot.getAllByRole('button', { name: 'Copy link' }).at(-1)!);
  await waitFor(() => expect(slot.inspection.experimental_clipboardWrites).toContainEqual({ text: window.location.origin + '/projects/proj_example/threads/thr_example?msg=12' }));
});

it('shows the failure reason and a quiet interruption label', async () => {
 const { slot } = await setup({ list: () => ({ items: [{ ...item, id:'ans_failure', status:'waiting', failedAt:1, failureReason:'Provider unavailable' }, { ...item, id:'ans_interrupted', question:'Stopped question', status:'waiting', interruptedAt:2, dismissedAt:2 }], nextCursor:null }) });
 expect(await slot.findByText('Provider unavailable')).toBeTruthy();
 expect(slot.getByText('Turn interrupted').className).not.toContain('text-destructive');
});
it.each([false,true])('Mark all read visibility follows %s',async showMarkAllRead=>{
 const {slot}=await setup({getPreferences:()=>({showMarkAllRead})});
 pickView(slot,'Unread');
 expect(!!slot.queryByRole('button',{name:'Mark all read'})).toBe(showMarkAllRead);
});
it('hides Mark all read by default',async()=>{
 const {slot}=await setup({getPreferences:()=>({})});pickView(slot,'Unread');expect(slot.queryByRole('button',{name:'Mark all read'})).toBeNull();
});
it.each(['header', 'entry'])('drops files onto the pool %s without creating duplicate entries', async target => {
  const { Pools } = await import('./inbox');
  const entry = { id: 'pool_example', threadId: item.threadId, quote: '', quoteSeq: null, itemId: null, note: 'Ready', attachments: [], revision: 0, createdAt: 1, updatedAt: 1 };
  const poolAdd = vi.fn(() => ({ id: 'pool_new' })), poolUpdate = vi.fn(() => ({ revision: 1 }));
  const file = new File(['data'], 'file.txt', { type: 'text/plain' });
  const upload = vi.fn(async () => ({ type: 'localFile', path: 'file.txt', name: 'file.txt' }));
  const slot = renderSlot({ component: Pools }, {}, { rpc: { pools: () => ({ pools: [{ threadId: item.threadId, threadTitle: 'Pool thread', projectId: 'pr_one', entries: [entry] }] }), poolAdd, poolUpdate }, sdk: { projects: { attachments: { upload } } } } as any);
  const editor = await slot.findByRole('textbox', { name: 'Pool note' });
  const zone = target === 'entry' ? editor.closest('form')! : slot.getByRole('link', { name: 'Pool thread' });
  fireEvent.dragOver(zone, { dataTransfer: { types: ['Files'] } });
  expect(zone.closest('[data-file-drop]')?.className).toContain('ring-ring');
  fireEvent.drop(zone, { dataTransfer: { files: [file], types: ['Files'] } });
  await waitFor(() => expect(upload).toHaveBeenCalledWith({ projectId: 'pr_one', clientFile: file, mimeType: 'text/plain' }));
  if (target === 'entry') {
    await waitFor(() => expect(poolUpdate).toHaveBeenCalledWith({ id: 'pool_example', note: 'Ready', attachments: [{ type: 'localFile', path: 'file.txt', name: 'file.txt' }], revision: 0 }), { timeout: 2000 });
    expect(poolAdd).not.toHaveBeenCalled();
  } else {
    await waitFor(() => expect(poolAdd).toHaveBeenCalledWith({ threadId: item.threadId, quote: '', note: '', attachments: [{ type: 'localFile', path: 'file.txt', name: 'file.txt' }] }));
    expect(poolUpdate).not.toHaveBeenCalled();
  }
});

it('opens a thread link from the chat in Agent Hub, while a bb-chat link and a modified click keep bb routing', async () => {
  const app = await loadPluginApp(() => import('./app'));
  const incoming = { ...item, id: 'ans_in', kind: 'update' as const, question: '[bb message from thread:thr_two]\n\nHello', answer: 'Thanks', trigger: { kind: 'agent' as const, sourceId: 'thr_two', sourceTitle: 'Two' } } as Item;
  const list = vi.fn((input: unknown) => ({ items: (input as { threadId?: string }).threadId === 'thr_two' ? [{ ...item, id: 'ans_two', threadId: 'thr_two', question: 'Second question', answer: 'Second answer' }] : [incoming], nextCursor: null }));
  const contact = (threadId: string, threadTitle: string) => ({ threadId, threadTitle, projectId: 'pr_one', projectName: 'P', unread: 0, lastAt: 1, preview: 'x' });
  const slot = renderSlot(app.navPanels[0]!, { subPath: '' }, { rpc: { recipients: () => ({ recipients: [contact('thr_one', 'One'), contact('thr_two', 'Two')] }), pools: () => ({ pools: [] }), list, counts: () => ({ unread: 0, waiting: 0, forMe: 0 }), markRead: () => ({ ok: true }), markThreadRead: () => ({ ok: true }) } });
  fireEvent.click((await slot.findAllByRole('option'))[0]!);
  const link = (await slot.findByText('Message from')).parentElement!.querySelector('a')!;
  expect(link.getAttribute('href')).toBe('/projects/pr_one/threads/thr_two');
  // A modified click is bb's split view, and a data-bb-chat link needs bb's chat, so both stay with bb.
  expect(fireEvent.click(link, { metaKey: true })).toBe(true);
  link.setAttribute('data-bb-chat', '');
  expect(fireEvent.click(link)).toBe(true);
  link.removeAttribute('data-bb-chat');
  expect(fireEvent.click(link)).toBe(false);
  expect(await slot.findByText('Second answer')).toBeTruthy();
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'thr_two' }));
});

describe('incoming update without a sender', () => {
  const render = async (extra: Partial<Item>) => {
    const { ItemCard } = await import('./app');
    return renderSlot({ component: () => <ul><ItemCard item={{ ...item, id: 'ans_upd', kind: 'update' as const, ...extra } as Item} chat /></ul> }, {}, {} as any);
  };
  it('draws no empty caption or lone link above the answer', async () => {
    const slot = await render({ trigger: { kind: 'other', sourceId: null } as Item['trigger'], question: '', answer: 'Done.' });
    expect(slot.getByText('Done.')).toBeTruthy();
    expect(slot.container.querySelector('[data-update-caption]')).toBeNull();
    expect(slot.getAllByRole('button', { name: 'Copy link' })).toHaveLength(1);
    expect(slot.getByText('Just now')).toBeTruthy();
  });
  it('keeps the caption, quote and both links for a message from an agent', async () => {
    const slot = await render({ trigger: { kind: 'agent', sourceId: 'thr_example', sourceTitle: 'Worker' } as Item['trigger'], question: '[bb message from thread:thr_example]\n\nHello', answer: 'Noted.' });
    expect(slot.container.querySelector('[data-update-caption]')).toBeTruthy();
    expect(slot.getByText('Hello')).toBeTruthy();
    expect(slot.getByText('Noted.')).toBeTruthy();
    expect(slot.getAllByRole('button', { name: 'Copy link' })).toHaveLength(2);
  });
});

describe('failed turn error', () => {
  const render = async (extra: Partial<Item>, retryTurn = vi.fn(() => ({ ok: true }))) => {
    const { ItemCard } = await import('./app');
    const failed = { ...item, status: 'waiting' as const, answer: null, failedAt: 1, ...extra };
    return renderSlot({ component: () => <ul><ItemCard item={failed} /></ul> }, {}, { rpc: { retryTurn } } as any);
  };
  it('expands a distinct reason under the title and error label', async () => {
    const slot = await render({ failureTitle: 'Provider limit reached', failureReason: 'Request rejected (429)' });
    expect(slot.getByText('Provider limit reached')).toBeTruthy();
    expect(slot.queryByText('Request rejected (429)')).toBeNull();
    const toggle = slot.getByRole('button', { name: /error/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(slot.getByText('Request rejected (429)').className).toContain('font-mono');
  });
  it.each([[{ failureReason: 'Request rejected' }, 'Request rejected'], [{ failureTitle: 'Provider limit reached' }, 'Provider limit reached'], [{}, 'Turn failed']])('shows %j with the error label and no toggle', async (extra, text) => {
    const slot = await render(extra);
    expect(slot.getByText(text)).toBeTruthy();
    expect(slot.getByText('error')).toBeTruthy();
    expect(slot.queryByRole('button', { name: /error/ })).toBeNull();
  });
  it('still retries the turn', async () => {
    const retryTurn = vi.fn(() => ({ ok: true }));
    const slot = await render({ failureTitle: 'Provider limit reached' }, retryTurn);
    fireEvent.click(slot.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(retryTurn).toHaveBeenCalledWith({ id: item.id }));
  });
});
