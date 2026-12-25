import { expect, it } from 'vitest';
import { waitOf, type Interaction, type WaitInput } from './wait';

const NOW = 1_000_000;
const started = (item: object, at = NOW - 60_000) => ({ type: 'item/started', createdAt: at, data: { item: { id: 'item_one', ...item } } });
const shell = (command = 'slots-run --job check -- npm test') => ({ type: 'commandExecution', command });
const titled = (title: string) => ({ type: 'toolCall', tool: 'other', presentation: { label: { pending: 'Running tool' }, title } });
const queued = (createdAt = NOW - 30_000, extra: object = {}) => ({ threadId: 'thr_example', pool: 'heavy', createdAt, machine: 'This Mac', place: 2, ...extra });
const of = (input: Partial<WaitInput>, now = NOW) => waitOf({ threadId: 'thr_example', events: [], queued: [], interactions: [], ...input }, now);
const lease = 'Waiting for a Slots local-model lease on local';

it('shows a slot wait of an open slots-run command after ten seconds, counted from the request', () => {
  const input = { events: [started(shell())], queued: [queued()] };
  expect(of(input, NOW - 20_001)).toBeUndefined();
  expect(of(input, NOW - 20_000)).toEqual({ reason: 'slot', since: NOW - 30_000, title: 'Waiting for a free slot', detail: 'This Mac · 2nd in line' });
  for (const [place, words] of [[1, '1st'], [3, '3rd'], [4, '4th'], [11, '11th'], [22, '22nd']] as const) expect(of({ ...input, queued: [queued(NOW - 30_000, { place })] })?.detail).toBe(`This Mac · ${words} in line`);
});
it('times a slot wait by the Slots sample, not by when its reply arrived', () => {
  const input = { events: [started(shell())], queued: [queued()] };
  expect(of({ ...input, queuedAt: NOW - 20_001 })).toBeUndefined();
  expect(of({ ...input, queuedAt: NOW - 20_000 })?.reason).toBe('slot');
});
it('recognises the other calls that wait for a slot: bb slots, the local model tool and the lease row', () => {
  for (const item of [shell('bb slots acquire --job check'), shell('bb slots request --job check'), { type: 'toolCall', server: 'bb-bridge', tool: 'local_models_ask' }])
    expect(of({ events: [started(item)], queued: [queued()] })?.reason).toBe('slot');
  // The lease row appears after its request, and takes only a local-model one.
  const events = [started(titled(lease), NOW - 27_000)];
  expect(of({ events, queued: [queued()] })).toBeUndefined();
  expect(of({ events, queued: [queued(NOW - 30_000, { pool: 'local-model' })], providerId: 'local-models' })?.reason).toBe('slot');
});
it('is not a wait when the request is not the open item\'s own', () => {
  // A background run queued while an unrelated command runs, or before this command started.
  expect(of({ events: [started(shell('npm run lint'))], queued: [queued()] })).toBeUndefined();
  expect(of({ events: [started(shell(), NOW - 20_000)], queued: [queued()] })).toBeUndefined();
  expect(of({ events: [{ type: 'item/completed', data: { item: { id: 'item_one' } } }, started(shell())], queued: [queued()] })).toBeUndefined();
  expect(of({ events: [{ type: 'turn/completed' }, started(shell())], queued: [queued()] })).toBeUndefined();
  expect(of({ events: [started(shell())], queued: [queued(NOW - 30_000, { threadId: 'thr_other' })] })).toBeUndefined();
  // Granted, or Slots unreachable: the lease title stays on the open item and says nothing.
  expect(of({ events: [started(titled(lease))], providerId: 'local-models' })).toBeUndefined();
});
it('says a local model is loading, from a local-models session only', () => {
  const events = [started(titled('Waiting for Example-2-Mini (Q4)'))];
  expect(of({ events, providerId: 'local-models' })).toEqual({ reason: 'model', since: NOW - 60_000, title: 'Loading the model', detail: 'Example-2-Mini (Q4)' });
  expect(of({ events: [started(titled('Waiting for Example-2-Mini: processing prompt 85%'))], providerId: 'local-models' })?.detail).toBe('Example-2-Mini · 85%');
  expect(of({ events, providerId: 'codex' })).toBeUndefined();
});
it('asks for approval for what the approval UI grants, not for questions or other elicitations', () => {
  const row = (payload: object, status = 'pending') => ({ id: 'int_one', status, createdAt: NOW - 15_000, payload }) as unknown as Interaction;
  const approval = row({ kind: 'approval', reason: null, subject: { kind: 'command', command: 'rm -r build' } });
  expect(of({ interactions: [approval] })).toEqual({ reason: 'approval', since: NOW - 15_000, title: 'Needs your approval', detail: 'rm -r build' });
  for (const kind of ['tool_approval', 'computer_use']) expect(of({ interactions: [row({ kind: 'provider-codex/mcp-elicitation', title: 'Approval', data: { kind, message: 'Allow the tool?' } })] })?.detail).toBe('Allow the tool?');
  expect(of({ interactions: [row({ kind: 'provider-codex/mcp-elicitation', title: 'Form', data: { kind: 'form' } })] })).toBeUndefined();
  expect(of({ interactions: [row({ kind: 'user_question', questions: [{ prompt: 'Which?' }] })] })).toBeUndefined();
  expect(of({ interactions: [row(approval.payload, 'resolved')] })).toBeUndefined();
});
