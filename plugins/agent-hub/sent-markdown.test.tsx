// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, waitFor } from '@testing-library/react';
import { renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { micromark } from 'micromark';
import { ItemCard, InlineCommentText } from './app';
import { itemSchema } from './contract';
import { sentMarkdown } from './sent-markdown';

const base = itemSchema.parse({snoozedUntil:null,failedAt:null,likelyInterim:false,options:null,taskKey:null,
  id: 'ans_one', kind: 'mine', threadId: 'thr_sent', projectId: 'pr_one', threadTitle: 'A thread', projectName: 'A project', status: 'answered', question: 'What changed?', questionSeq: 10,
  requestId: null, turnId: null, candidate: null, candidateSeq: null, interim: null, interimSeq: null, answer: 'The answer', answerSeq: 20, answerSource: 'turn', resolveTurnId: null, note: null, readAt: null, pinned: false, dismissedAt: null, threadDeleted: false, createdAt: Date.now(), updatedAt: Date.now(),
});
const sdk = { threads: { get: async () => ({ id:'thr_sent', projectId:'p', environmentId:'e', providerId:'codex' }) }, projects:{ commands:async () => ({ commands:[{ name:'optimize', source:'skill', origin:'user', description:null, argumentHint:null }] }) } };
const formatted = '## Title\n\n- one\n- two\n\n**bold** and `code`\n\n> quoted';
afterEach(cleanup);
const bodies = (node: ParentNode) => Array.from(node.querySelectorAll<HTMLElement>('[data-testid="bb-markdown"]'));
// The SDK's test Markdown only prints the source it gets. The pinned parser renders that source here, raw HTML allowed as bb's
// renderer allows it, so HTML left unescaped would become an element.
function rendered(source: string) {
  const node = document.createElement('div');
  node.innerHTML = micromark(source, { allowDangerousHtml:true });
  return node;
}
const elements = (node: Element) => Array.from(node.querySelectorAll('*'), child => child.tagName.toLowerCase());
const visible = (node: Element) => node.textContent!.replace(/\u00a0/g, ' ').trim();

it('draws a sent message with the renderer and text of an agent reply', () => {
  const slot = renderSlot({ component:ItemCard }, { item:{ ...base, question:formatted, answer:formatted }, chat:true }, { sdk } as any);
  const sent = bodies(slot.container).find(node => !node.closest('[data-agent-body]'))!;
  const reply = slot.container.querySelector<HTMLElement>('[data-agent-body] [data-testid="bb-markdown"]')!;
  expect(rendered(sent.textContent!).innerHTML).toBe(rendered(reply.textContent!).innerHTML);
  expect(elements(rendered(sent.textContent!))).toEqual(['h2', 'ul', 'li', 'li', 'p', 'strong', 'code', 'blockquote', 'p']);
  // Line breaks typed without Markdown stay, and a collapsed bubble still leaves room for the reply under a long quote.
  expect(sent.className).toContain('[&_p]:whitespace-pre-wrap');
  expect(reply.className).not.toContain('whitespace-pre');
  expect(sent.closest('.line-clamp-6')!.className).toContain('[&_blockquote]:line-clamp-3');
  expect(sent.closest('.whitespace-pre-wrap')).toBeNull();
});

it('keeps single line breaks, links and task keys, shows HTML as text and copies the source', async () => {
  const question = 'first line\nsecond line EXA-1\nsee @thread:thr_other and [docs](https://example.com)\nhttps://bb.example/threads/thr_example?msg=5\n<img src=x onerror=alert(1)>';
  const copy = vi.fn(async () => true);
  const slot = renderSlot({ component:ItemCard }, { item:{ ...base, question, answer:null, status:'waiting' }, chat:true }, { sdk, rpc:{ workBoardProjects:() => ({ projects:[{ id:'p', name:'P', prefix:'EXA' }] }) }, experimental_copyToClipboard:copy } as any);
  await waitFor(() => expect(bodies(slot.container)[0]!.textContent).toContain('[EXA-1](/plugins/work-board/work-board/task/EXA-1)'));
  const shown = bodies(slot.container)[0]!.textContent!;
  expect(shown).toContain('first line\nsecond line');
  expect(shown).toContain('see @thread:thr_other and [docs](https://example.com)\n@thread:thr_example#msg=5\n');
  const view = rendered(shown);
  expect(view.querySelector('p')!.textContent).toContain('first line\nsecond line EXA-1\n');
  expect(Array.from(view.querySelectorAll('a'), a => [a.textContent, a.getAttribute('href')])).toEqual([['EXA-1', '/plugins/work-board/work-board/task/EXA-1'], ['docs', 'https://example.com']]);
  expect(view.textContent).toContain('<img src=x onerror=alert(1)>');
  expect(view.querySelector('img')).toBeNull();
  fireEvent.click(slot.getByRole('button', { name:'Copy' }));
  await waitFor(() => expect(copy).toHaveBeenCalledWith({ text:question }));
});

it('draws a message from another session or a plugin the same way, with its inline-vis page left as text', async () => {
  const question = '[bb message from thread:thr_other]\n\n## Brief\n<b>not bold</b>\n\n```inline-vis\n<p>page</p>\n```\n::task{key="EXA-4"}';
  const slot = renderSlot({ component:ItemCard }, { item:{ ...base, kind:'update' as const, question, questionSeq:null, trigger:{ kind:'thread' as const, sourceId:'thr_other', sourceTitle:null } } as any, chat:true }, { sdk:{ ...sdk, plugins:{ callRpc:async ({ method }: { method: string }) => method === 'getTaskByKey' ? { task:{ key:'EXA-4', title:'Example', status:'todo', projectId:'p1' } } : { projects:[] } } } } as any);
  await waitFor(() => expect(slot.container.textContent).toContain('Example'));
  const quote = slot.container.querySelector<HTMLElement>('[data-agent-message] [data-testid="bb-markdown"]')!;
  expect(elements(rendered(quote.textContent!))).toEqual(['h2', 'p', 'pre', 'code']);
  expect(rendered(quote.textContent!).querySelector('p')!.textContent).toBe('<b>not bold</b>');
  expect(rendered(quote.textContent!).querySelector('pre')!.textContent).toBe('<p>page</p>\n');
  expect(slot.container.querySelector('[data-agent-message] a[href="/plugins/work-board/work-board/task/EXA-4"]')!.textContent).toContain('EXA-4');
  expect(quote.className).toContain('[&_p]:whitespace-pre-wrap');
  expect(slot.container.querySelector('iframe')).toBeNull();
});

it('keeps a leading command as a pill before the message\'s Markdown', async () => {
  const slot = renderSlot({ component:InlineCommentText }, { text:'/optimize the **parser**\n\n- first', threadId:'thr_sent' }, { sdk } as any);
  await waitFor(() => expect(slot.container.querySelector('[aria-label="command: optimize"]')).toBeTruthy());
  expect(bodies(slot.container)[0]!.textContent).toBe(' the **parser**\n\n- first');
  expect(bodies(slot.container)[0]!.className).toContain('[&>p:first-child]:inline');
});

it('keeps the line break after a command on its own line', async () => {
  const slot = renderSlot({ component:InlineCommentText }, { text:'/optimize\nreview the parser', threadId:'thr_sent' }, { sdk } as any);
  await waitFor(() => expect(slot.container.querySelector('[aria-label="command: optimize"]')).toBeTruthy());
  expect(bodies(slot.container)[0]!.className).not.toContain('inline');
});

it.each([
  ['inline tags', 'a <b>x</b> y'],
  ['Markdown inside a tag', '<b title="**bold** [a](b) `c` &amp; $d$ https://example.com">label</b>'],
  ['a comment', 'before <!-- note to **self** --> after'],
  ['a comment block', '<!-- note to self -->\n\n<!--\n\n    indented _note_\n-->'],
  ['a block', '<div onclick="x()">\n  **hi**\n> not a quote\n</div>'],
  ['a script', '<script>\n\n    alert(1)\n\n</script>'],
  ['a tag in a formatted link label', '[**<b onclick=x>y</b>** *<i>z</i>*](https://example.com)'],
  ['a tag in a list and a quote', '- <i>a</i>\n\n> <div>\n> b\n> </div>\n\n- <span\n  title="c">'],
  ['indented lines after escaped HTML', '<?x?>\n    <b>y</b>'],
  ['a byte order mark', '\uFEFF<b>x'],
])('keeps pasted HTML literal: %s', (_, text) => {
  const view = rendered(sentMarkdown(text));
  expect(elements(view).filter(tag => !['p', 'ul', 'li', 'blockquote', 'a', 'strong', 'em'].includes(tag))).toEqual([]);
  // Every piece of HTML in the source is in the visible text, as written.
  for (const tag of text.match(/<[^<>\n]*>/g) ?? []) expect(visible(view)).toContain(tag);
  for (const line of text.replace(/^\uFEFF/, '').split('\n').filter(line => /^(?!\[|-|>)/.test(line))) expect(visible(view)).toContain(line.trim());
});

it('leaves a tag after an unmatched backtick literal', () => {
  const view = rendered(sentMarkdown('- a `\n- <b> `'));
  expect(view.querySelector('b')).toBeNull();
  expect(visible(view)).toContain('<b> `');
});

it.each([
  'a `<b>` and ``x <i> ` y``',
  '```html\n<div>\n<!-- kept -->\n</div>\n```',
  '> ~~~\n> <b>\n> ~~~',
  'text\n\n    <pre>indented</pre>',
  '`https://bb.example/threads/thr_example` [the thread](https://bb.example/threads/thr_example) <https://example.com>',
  'a < b, x <= y -> z',
])('leaves code, links and comparisons as written: %j', text => {
  expect(sentMarkdown(text)).toBe(text);
});

it('drops Work Board\'s hidden marker and turns a pasted thread link into a mention', () => {
  expect(sentMarkdown('<!-- work-board-task:EXA-1 -->\nPick up https://bb.example/projects/proj_example/threads/thr_example?msg=5')).toBe('\nPick up @thread:thr_example#msg=5');
});
