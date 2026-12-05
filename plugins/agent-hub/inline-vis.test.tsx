// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, fireEvent, waitFor } from '@testing-library/react';
import { renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { LocalLinks, localLink } from './inline-vis';

afterEach(cleanup);

it('reads local file links and leaves app routes and URLs alone', () => {
  expect(localLink('/repo/a%20b.md#L12-L20')).toEqual({ path: '/repo/a b.md', line: 12 });
  expect(localLink('file:///tmp/x.ts:7')).toEqual({ path: '/tmp/x.ts', line: 7 });
  expect(localLink('docs/ui.md')).toEqual({ path: 'docs/ui.md', line: null });
  for (const href of ['https://x.y/a.md', '/plugins/work-board/work-board/task/A-1', '/threads/t1', '#top', '//cdn/x', 'mailto:a@b']) expect(localLink(href)).toBeNull();
});

it('opens a message’s local file links in bb’s file preview', async () => {
  const sdk = { threads: { get: async () => ({ id: 't', environmentId: 'env' }) }, environments: { get: async () => ({ id: 'env', hostId: 'host', path: '/repo/' }) } };
  // The harness's Markdown is a stub, so the anchors bb's Markdown renders stand here as plain ones.
  const links = [['inside', '/repo/src/a.ts#L3'], ['outside', '/Users/me/notes.md'], ['relative', './docs/ui.md'], ['web', 'https://example.com']];
  const slot = renderSlot({ component: () => <LocalLinks threadId="t">{links.map(([name, href]) => <a key={name} href={href}>{name}</a>)}</LocalLinks> }, {}, { sdk } as any);
  for (const name of ['inside', 'outside', 'relative', 'web']) fireEvent.click(slot.getByText(name));
  await waitFor(() => expect(slot.inspection.navigateCalls.filter(call => call.method === 'experimental_openFilePreview')).toHaveLength(3));
  expect(slot.inspection.navigateCalls.map(call => call.method === 'experimental_openFilePreview' ? call.options : call.method)).toEqual([
    { target: { kind: 'workspace', environmentId: 'env', path: 'src/a.ts' }, location: { kind: 'line', line: 3, column: null } },
    { target: { kind: 'host', hostId: 'host', path: '/Users/me/notes.md' }, location: null },
    { target: { kind: 'workspace', environmentId: 'env', path: 'docs/ui.md' }, location: null },
  ]);
});
it('opens a message’s local images in bb’s file preview and ignores web or data images', async () => {
  const sdk = { threads: { get: async () => ({ id: 't_img', environmentId: 'env' }) }, environments: { get: async () => ({ id: 'env', hostId: 'host', path: '/repo/' }) } };
  const imgs = [
    ['host-route', '/api/v1/threads/t_img/host-files/Users/me/shot.jpg'],
    ['env-route', '/api/v1/environments/env/files/docs%2Fshot.png'],
    ['relative', './assets/pic.png'],
    ['web', 'https://example.com/pic.png'],
    ['data', 'data:image/png;base64,AA=='],
  ];
  const slot = renderSlot({ component: () => <LocalLinks threadId="t_img">{imgs.map(([alt, src]) => <img key={alt} alt={alt} src={src} />)}</LocalLinks> }, {}, { sdk } as any);
  for (const [alt] of imgs) fireEvent.click(slot.getByAltText(alt));
  await waitFor(() => expect(slot.inspection.navigateCalls.filter(call => call.method === 'experimental_openFilePreview')).toHaveLength(3));
  expect(slot.inspection.navigateCalls.map(call => call.method === 'experimental_openFilePreview' ? call.options : call.method)).toEqual([
    { target: { kind: 'workspace', environmentId: 'env', path: 'docs/shot.png' }, location: null },
    { target: { kind: 'host', hostId: 'host', path: '/Users/me/shot.jpg' }, location: null },
    { target: { kind: 'workspace', environmentId: 'env', path: 'assets/pic.png' }, location: null },
  ]);
});
it('draws a ::task directive as a card with the task title and status name, linking to the task', async () => {
  const { AgentMarkdown } = await import('./inline-vis');
  const callRpc = async ({ method }: { method: string }) => method === 'getTaskByKey' ? { task: { key: 'EXA-4', title: 'Example plan', status: 'todo', projectId: 'p1' } } : { projects: [{ id: 'p1', statuses: [{ id: 'todo', name: 'Todo' }] }] };
  const slot = renderSlot({ component: AgentMarkdown }, { content: 'Plan:\n::task{key="EXA-4"}', threadId: 'thr_example' }, { sdk: { plugins: { callRpc } } } as any);
  await waitFor(() => expect(slot.container.textContent).toContain('Example plan'));
  expect(slot.container.textContent).toContain('Todo'); expect(slot.container.textContent).not.toContain('::task');
  expect(slot.container.querySelector('a')?.getAttribute('href')).toBe('/plugins/work-board/work-board/task/EXA-4');
});

it('links bare task keys of connected projects and leaves code, links, URLs, paths and look-alikes as written', async () => {
  const { linkTaskKeys } = await import('./task-links');
  const link = (key: string) => `[${key}](/plugins/work-board/work-board/task/${key})`;
  expect(linkTaskKeys('EXA-1 and EXA-2.', [])).toBe('EXA-1 and EXA-2.');
  expect(linkTaskKeys('**EXA-1**: done (EXA-2), GPT-5, UTF-8, XEXA-3, EXA-4a', ['EXA'])).toBe(`**${link('EXA-1')}**: done (${link('EXA-2')}), GPT-5, UTF-8, XEXA-3, EXA-4a`);
  const kept = ['`EXA-1`', '``a `EXA-1` b``', '[EXA-1](/x)', '![EXA-1](a.png)', '[see EXA-1][ref]', '[ref]: https://example.com/EXA-1', '<https://example.com/EXA-1>', 'https://example.com/?task=EXA-1', 'www.example.com/EXA-1', '/plugins/work-board/work-board/task/EXA-1/plan', 'docs/EXA-1.md', '<!-- EXA-1 -->'];
  for (const text of kept) expect(linkTaskKeys(text, ['EXA'])).toBe(text);
  expect(linkTaskKeys('EXA-1\n```\nEXA-2\n```\n~~~~md\nEXA-3\n~~~\nstill code EXA-4\n~~~~\nEXA-5', ['EXA'])).toBe(`${link('EXA-1')}\n\`\`\`\nEXA-2\n\`\`\`\n~~~~md\nEXA-3\n~~~\nstill code EXA-4\n~~~~\n${link('EXA-5')}`);
  expect(linkTaskKeys('Text\n\n    code EXA-1\n\n- item\n\n    more EXA-2\n  1. sub EXA-3', ['EXA'])).toBe(`Text\n\n    code EXA-1\n\n- item\n\n    more ${link('EXA-2')}\n  1. sub ${link('EXA-3')}`);
  expect(linkTaskKeys('A `EXA-1\n\nEXA-2` b', ['EXA'])).toBe(`A \`${link('EXA-1')}\n\n${link('EXA-2')}\` b`);
});
