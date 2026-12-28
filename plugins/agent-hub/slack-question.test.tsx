// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { loadPluginApp, renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin from './server';
import { Inbox } from './inbox';
import { itemSchema, type Item } from './contract';
import { slackQuestionId } from './slack-question';

afterEach(() => { cleanup(); localStorage.clear(); });
const now = Date.now();
const update = (id: string, question: string, sourceId: string, over: Partial<Item> = {}): Item => itemSchema.parse({ id, kind: 'update', threadId: 'thr_one', projectId: 'pr_one', threadTitle: 'One', projectName: 'Project', status: 'answered', question, questionSeq: null, requestId: null, turnId: null, candidate: null, candidateSeq: null, interim: null, interimSeq: null, answer: 'Done.', answerSeq: 2, answerSource: 'turn', resolveTurnId: null, note: null, snoozedUntil: null, failedAt: null, likelyInterim: false, options: null, taskKey: null, readAt: null, pinned: false, dismissedAt: null, threadDeleted: false, createdAt: now, updatedAt: now, trigger: { kind: 'plugin', sourceId, sourceTitle: null }, ...over });
const request = (id: string, over: Partial<Item> = {}) => update(id, `[slack-question ${id.slice(4)}] New Slack message.`, 'slack', over);
const channel = { name: 'project-help', private: true };
const message = (over: object = {}) => ({ channel, author: 'Example Author', text: 'When is the next version?', at: now, url: 'https://example.com/p1', outcome: 'answered', reply: null, card: null, ...over });

function setup(items: Item[], get: (input: { id: string }) => unknown, queue: object[] = []) {
  const read = vi.fn(get);
  const slot = renderSlot({ component: Inbox }, {}, {
    rpc: { recipients: () => ({ recipients: [{ threadId: 'thr_one', threadTitle: 'One', projectId: 'pr_one', projectName: 'Project', unread: 0, lastAt: now, preview: '' }] }), list: () => ({ items, nextCursor: null }), queueRowLinks: () => ({ linked: [], replying: false }), markRead: () => ({ ok: true }), markThreadRead: () => ({ ok: true }), 'messages.get': read },
    sdk: { plugins: { list: async () => ({ plugins: [{ id: 'slack', name: 'Slack', icon: 'MessageSquare' }] }) }, projects: { attachments: { read: () => new Promise(() => {}) } }, threads: { queuedMessages: { list: async () => queue }, context: async () => ({ usage: null }) } },
  } as any);
  const open = async () => fireEvent.click(await within(within(slot.container).getByRole('listbox', { name: 'Recipients' })).findByRole('option'));
  const row = (id: string) => document.querySelector(`[data-history-ids="${id}"]`) as HTMLElement;
  return { slot, read, open, row };
}

it('reads the id only from the Slack plugin and the brief of its own session', () => {
  expect(slackQuestionId('slack', '[slack-question 0a1b-2c] New Slack message.')).toBe('0a1b-2c');
  expect(slackQuestionId('spawn-gate', '[bb message from plugin:spawn-gate]\n\n[slack-question a1] New Slack message.\nagent-admission v1 token=x')).toBe('a1');
  expect(slackQuestionId('example-plugin', '[slack-question a1] New Slack message.')).toBeNull();
  expect(slackQuestionId(null, '[slack-question a1] New Slack message.')).toBeNull();
  expect(slackQuestionId('slack', 'About [slack-question a1]')).toBeNull();
});

it('shows every message of a request with its reply, outcome and links, and follows the outcome', async () => {
  const messages = [
    message({ reply: { text: 'On Thursday.', at: now + 60000 } }),
    message({ author: 'Second Person', text: 'Please add CSV export', outcome: 'created', card: 'EXA-12' }),
    message({ author: 'Third Person', outcome: 'offered' }),
    message({ author: '', outcome: 'offered' }),
    message({ outcome: 'skipped' }), message({ outcome: 'failed', url: '' }), message({ outcome: 'cancelled' }), message({ outcome: 'working' }),
  ];
  const t = setup([request('ans_r1')], () => ({ messages, waiting: 0 }));
  await t.open();
  await waitFor(() => expect(t.row('ans_r1')?.querySelectorAll('[data-slack-messages] > li')).toHaveLength(8));
  expect(t.read).toHaveBeenCalledWith({ id: 'r1' });
  const caption = t.row('ans_r1').querySelector('[data-update-caption]') as HTMLElement;
  await waitFor(() => expect(caption.textContent).toMatch(/^Message from Slackproject-help/));
  expect(within(caption).getByRole('img', { name: 'Private channel' })).toBeTruthy();
  const lines = Array.from(t.row('ans_r1').querySelectorAll<HTMLElement>('[data-slack-messages] > li'));
  expect(lines[0]!.textContent).toMatch(/^Example Author.*When is the next version\?Bot reply .*On Thursday\.Answered·Open in Slack$/);
  expect(lines[0]!.querySelectorAll('time')).toHaveLength(2);
  expect(within(lines[0]!).getByRole('link', { name: 'Open in Slack' }).getAttribute('href')).toBe('https://example.com/p1');
  expect(within(lines[1]!).getByRole('link', { name: 'EXA-12' }).getAttribute('href')).toBe('/plugins/work-board/work-board/task/EXA-12');
  expect(lines[2]!.textContent).toContain('Task offered, waiting for Third Person');
  expect(lines[3]!.textContent).toContain('Task offered, waiting for the author');
  expect(lines.slice(4).map(line => line.textContent)).toEqual([expect.stringContaining('Skipped'), expect.stringContaining('Failed: no answer in 10 minutes'), expect.stringContaining('Canceled'), expect.stringContaining('Answering…')]);
  expect(within(lines[5]!).queryByRole('link')).toBeNull();
  expect(t.row('ans_r1').textContent).not.toContain('slack-question');
  // Only the agent's answer offers Reply: quoting the request would put nothing people wrote into the message.
  expect(within(t.row('ans_r1')).getAllByRole('button', { name: 'Reply to message' })).toHaveLength(1);
  messages[7] = message({ outcome: 'answered' });
  await t.slot.behavior.experimental_invalidateRpc(['messages'], 'slack');
  await waitFor(() => expect(t.row('ans_r1').textContent).not.toContain('Answering…'));
});

it('draws Slack text as plain text', async () => {
  const text = '**bold** <img src=x onerror=alert(1)> [link](https://example.com) https://example.com @thread:thr_example /compact EXA-1\n# heading';
  const t = setup([request('ans_r1')], () => ({ messages: [message({ text, author: '<b>Name</b>', url: 'javascript:alert(1)', reply: { text, at: now } })], waiting: 0 }));
  await t.open();
  await waitFor(() => expect(t.row('ans_r1')?.querySelector('[data-slack-messages]')).toBeTruthy());
  const list = t.row('ans_r1').querySelector('[data-slack-messages]')!;
  expect(Array.from(list.querySelectorAll('p'), p => p.textContent)).toEqual([text, text]);
  expect(list.textContent).toContain('<b>Name</b>');
  expect(list.querySelector('a, img, b, strong, h1, button')).toBeNull();
});

it('keeps requests in full instead of folding them into background updates', async () => {
  const t = setup([request('ans_r2'), request('ans_r1', { createdAt: now - 1000 })], ({ id }) => ({ messages: [message({ text: 'Text of ' + id })], waiting: 0 }));
  await t.open();
  expect(await t.slot.findByText('Text of r1')).toBeTruthy();
  expect(t.slot.getByText('Text of r2')).toBeTruthy();
});

it('says in one line that the messages are unavailable, and leaves other plugins as they were', async () => {
  const other = update('ans_o1', '[slack-question r9] from another plugin', 'example-plugin');
  for (const get of [() => ({ messages: [], waiting: 0 }), () => { throw new Error('plugin is disabled'); }]) {
    const t = setup([other, request('ans_r1', { createdAt: now + 1 })], get);
    await t.open();
    await waitFor(() => expect(t.row('ans_r1')?.textContent).toContain('Slack messages are unavailable.'), { timeout: 10000 });
    expect(t.read.mock.calls.every(([input]) => input.id === 'r1')).toBe(true);
    expect(t.slot.queryByRole('alert')).toBeNull();
    cleanup(); localStorage.clear();
  }
  const t = setup([other], () => ({ messages: [], waiting: 0 }));
  await t.open();
  await waitFor(() => expect(t.row('ans_o1')?.querySelector('[data-agent-message]')?.textContent).toContain('from another plugin'));
  expect(t.read).not.toHaveBeenCalled();
}, 30000);

const queued = (id: string, request: string) => ({ id, threadId: 'thr_one', originPluginId: 'slack', content: [{ type: 'text', text: `[slack-question ${request}] New Slack message.`, mentions: [] }, { type: 'text', text: 'Rules for the agent', mentions: [], visibility: 'agent-only' }], createdAt: 1, updatedAt: 1 });

it('queues a request in two lines: channel, author and how many wait, then the first message', async () => {
  const data: Record<string, unknown> = {
    named: { messages: [message({ text: 'Can I change the language?' })], waiting: 2 },
    unnamed: { messages: [message({ author: '', channel: { name: 'project-help', private: false } })], waiting: 0 },
    unknown: { messages: [], waiting: 0 },
  };
  const t = setup([], ({ id }) => data[id], [queued('q1', 'named'), queued('q2', 'unnamed'), queued('q3', 'unknown')]);
  await t.open();
  const lines = async (id: string) => { await waitFor(() => expect(document.querySelector(`[data-queue-row="${id}"] [data-slack-queue]`)).toBeTruthy()); return Array.from(document.querySelector(`[data-queue-row="${id}"] [data-slack-queue]`)!.children, line => line.textContent); };
  expect(await lines('q1')).toEqual(['project-help · Example Author+2 more', 'Can I change the language?']);
  expect(await lines('q2')).toEqual(['#project-help', 'When is the next version?']);
  // jsdom lays nothing out: each of the two lines must be one that cannot wrap.
  for (const line of Array.from(document.querySelector('[data-queue-row="q1"] [data-slack-queue]')!.children)) expect((line.querySelector('.truncate') ?? line).classList.contains('truncate')).toBe(true);
  // Shown actions take their own space instead of covering the two lines.
  const actions = document.querySelector('[data-queue-row="q1"] [aria-label="Send queued message 1 now"]')!.parentElement!;
  for (const state of ['hover', 'focus-within']) expect(actions.classList.contains(`group-${state}/dispatch-row:static`)).toBe(true);
  await waitFor(() => expect(document.querySelector('[data-queue-row="q3"]')?.textContent).toBe('Slack message (details unavailable)'));
  expect(t.slot.container.textContent).not.toContain('slack-question');
  // Saving an edit would rebuild the input from the visible text and drop the hidden rules.
  const controls = Array.from(document.querySelectorAll('[data-queue-row] button'), button => button.getAttribute('aria-label') ?? '');
  expect(controls).toContain('Send queued message 1 now');
  expect(controls.filter(label => /^(Edit|Merge) /.test(label))).toEqual([]);
});

it('queues the brief of a Slack session in the same two lines', async () => {
  const brief = `demo-spawn v2 card=demo mode=fixture\nagent-admission v1 token=${'0'.repeat(64)}\n\n[slack-question a1] New Slack message.`;
  // The history item of the same brief is what marks the queued row as the launch brief.
  const t = setup([update('ans_b1', brief, 'spawn-gate')], () => ({ messages: [message({})], waiting: 0 }), [{ ...queued('q1', 'a1'), originPluginId: 'spawn-gate', content: [{ type: 'text', text: brief, mentions: [] }] }]);
  await t.open();
  await waitFor(() => expect(document.querySelector('[data-queue-row="q1"] [data-slack-queue]')).toBeTruthy());
  const row = document.querySelector('[data-queue-row="q1"]')!;
  expect(row.textContent).not.toContain('Launch brief');
  expect(row.textContent).not.toContain('agent-admission');
  expect(row.querySelector('[aria-label="Edit queued message 1"]')).toBeNull();
});

it('keeps Slack text out of what the agent tools, CLI and recipients answer', async () => {
  const secret = 'Text written in Slack', callRpc = vi.fn(async () => ({ messages: [message({ text: secret })], waiting: 0 }));
  const spawnPrompt = `example-launch v1 card=EXA-1 role=worker\nagent-admission v1 token=${'0'.repeat(64)}\n\n[slack-question b2] New Slack message.`;
  let eventsByThread: Record<string, any[]> = {
    t: [
      { seq: 1, type: 'client/turn/requested', data: { initiator: 'user', originPluginId: 'slack', requestId: 'r', input: [{ type: 'text', text: '[slack-question a1] New Slack message.' }] } },
      { seq: 2, type: 'turn/started', scope: { turnId: 'x' }, data: {} },
      { seq: 3, type: 'turn/input/accepted', scope: { turnId: 'x' }, data: { clientRequestId: 'r' } },
    ],
    t_spawn: [
      { seq: 1, type: 'client/turn/requested', data: { initiator: 'user', originPluginId: 'spawn-gate', requestId: 'r2', input: [{ type: 'text', text: spawnPrompt }] } },
      { seq: 2, type: 'turn/started', scope: { turnId: 'y' }, data: {} },
      { seq: 3, type: 'turn/input/accepted', scope: { turnId: 'y' }, data: { clientRequestId: 'r2' } },
    ],
  };
  const host = createFakePluginHost({ pluginId: 'agent-hub', sdk: { plugins: { callRpc }, threads: { list: async () => [], get: async ({ threadId }: any) => makeThreadResponse({ id: threadId, projectId: 'p', title: 'Thread title' }), events: { list: async ({ threadId }: any) => eventsByThread[threadId] ?? [] }, queue: { list: async () => [] } }, projects: { list: async () => [] } } } as any);
  plugin(host.bb);
  await host.harness.behavior.emitThreadEvent('experimental_thread.events', { thread: makeThreadResponse({ id: 't', projectId: 'p' }) } as any);
  await host.harness.behavior.emitThreadEvent('experimental_thread.events', { thread: makeThreadResponse({ id: 't_spawn', projectId: 'p' }) } as any);
  eventsByThread = {};
  const stored = () => host.bb.storage.database().prepare("SELECT trigger_source,question FROM items WHERE trigger_source IN ('slack','spawn-gate') ORDER BY thread_id").all();
  await vi.waitFor(() => expect(stored()).toEqual([
    { trigger_source: 'slack', question: '[slack-question a1] New Slack message.' },
    { trigger_source: 'spawn-gate', question: spawnPrompt },
  ]));
  const recipients = await host.harness.behavior.callRpc('recipients', {});
  const answers = [
    await host.harness.behavior.callAgentTool('agent_hub_list', {}, { threadId: 't', projectId: 'p' }),
    await host.harness.behavior.callAgentTool('agent_hub_list', {}, { threadId: 't_spawn', projectId: 'p' }),
    await host.harness.behavior.runCli(['list']),
    recipients,
  ];
  expect(JSON.stringify(answers)).not.toContain(secret);
  expect(recipients).toMatchObject({
    recipients: expect.arrayContaining([
      expect.objectContaining({ threadId: 't', preview: 'Slack message', slackQuestionId: 'a1' }),
      expect.objectContaining({ threadId: 't_spawn', preview: 'Slack message', slackQuestionId: 'b2' }),
    ]),
  });
  expect(callRpc.mock.calls.filter(([input]: any) => input.pluginId === 'slack')).toEqual([]);
  await host.harness.lifecycle.dispose();
});

it('shows channel, author and text start in contacts for Slack sessions and a neutral Slack label when unavailable', async () => {
  const data: Record<string, unknown> = {
    s1: { messages: [message({ text: 'When is the next version?' })], waiting: 1 },
    s2: { messages: [message({ channel: { name: 'general', private: false }, author: 'Second Person', text: 'Can we deploy today?' })], waiting: 0 },
    s3: { messages: [], waiting: 0 },
  };
  const recipients = [
    { threadId: 'thr_one', threadTitle: 'Separate session', projectId: 'pr_one', projectName: 'Project', unread: 1, lastAt: now, preview: 'Slack message', slackQuestionId: 's1' },
    { threadId: 'thr_two', threadTitle: 'Manager session', projectId: 'pr_one', projectName: 'Project', unread: 0, lastAt: now - 1000, preview: 'Slack message', slackQuestionId: 's2' },
    { threadId: 'thr_three', threadTitle: 'Missing message', projectId: 'pr_one', projectName: 'Project', unread: 0, lastAt: now - 2000, preview: 'Slack message', slackQuestionId: 's3' },
  ];
  const slot = renderSlot({ component: Inbox }, {}, {
    rpc: { recipients: () => ({ recipients }), list: () => ({ items: [], nextCursor: null }), queueRowLinks: () => ({ linked: [], replying: false }), markRead: () => ({ ok: true }), markThreadRead: () => ({ ok: true }), 'messages.get': ({ id }: { id: string }) => data[id] },
    sdk: { plugins: { list: async () => ({ plugins: [{ id: 'slack', name: 'Slack', icon: 'MessageSquare' }] }) }, projects: { attachments: { read: () => new Promise(() => {}) } }, threads: { queuedMessages: { list: async () => [] }, context: async () => ({ usage: null }) } },
  } as any);
  const listbox = within(slot.container).getByRole('listbox', { name: 'Recipients' });
  const row1 = await within(listbox).findByRole('option', { name: /Separate session/ });
  await waitFor(() => expect(row1.querySelector('[data-slack-contact]')?.textContent).toContain('Slack · project-help · Example Author+1 moreWhen is the next version?'));
  expect(within(row1).getByRole('img', { name: 'Private channel' })).toBeTruthy();
  const row2 = within(listbox).getByRole('option', { name: /Manager session/ });
  expect(row2.querySelector('[data-slack-contact]')?.textContent).toContain('Slack · #general · Second PersonCan we deploy today?');
  const row3 = within(listbox).getByRole('option', { name: /Missing message/ });
  await waitFor(() => expect(row3.textContent).toContain('Slack message (details unavailable)'));
  expect(listbox.textContent).not.toContain('slack-question');
  expect(listbox.textContent).not.toContain('Spawn Gate');

  // Also works in the sidebar contacts list.
  const app = await loadPluginApp(() => import('./app'));
  const sidebar = renderSlot(app.threadLists[0]!, { activeThreadId: null, activeProjectId: null, isCompactViewport: false, searchQuery: '', onNavigate: vi.fn() }, {
    rpc: { recipients: () => ({ recipients: [recipients[1]!, recipients[2]!] }), list: () => ({ items: [], nextCursor: null }), counts: () => ({ unread: 0, waiting: 0, forMe: 0, inbox: 0 }), 'messages.get': ({ id }: { id: string }) => { if (id === 's3') throw new Error('disabled'); return data[id]; } },
  } as any);
  const sideOk = await within(sidebar.container).findByRole('option', { name: /Manager session/ });
  await waitFor(() => expect(sideOk.querySelector('[data-slack-contact]')?.textContent).toContain('Slack · #general · Second PersonCan we deploy today?'));
  const sideErr = within(sidebar.container).getByRole('option', { name: /Missing message/ });
  await waitFor(() => expect(sideErr.textContent).toContain('Slack message (details unavailable)'));
  expect(sidebar.container.textContent).not.toContain('slack-question');
});
