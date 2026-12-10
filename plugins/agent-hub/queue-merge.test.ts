import { describe, expect, it } from 'vitest';
import type { QueueRow } from './queue-message';
import { displayQueueOrder } from './queue-order';
import {
  AUTO_MERGE_SEPARATOR,
  MAX_MERGED_CHARS,
  MAX_MERGED_PARTS,
  canAutoMergePair,
  findAutoMergePair,
  isAutoMergeEligible,
  mergedThreadInput,
} from './queue-merge';

function makeRow(overrides: Partial<QueueRow> = {}): QueueRow {
  return {
    id: 'q1',
    origin: null,
    originPluginId: null,
    initiator: 'agent',
    senderThreadId: 'thr_sender',
    threadId: 'thr_target',
    content: [{ type: 'text', text: '[bb message from thread:thr_sender]\n\nHello', mentions: [] }],
    model: 'model-a',
    reasoningLevel: 'medium',
    permissionMode: 'auto',
    serviceTier: 'default',
    groupWithNext: false,
    sendAt: null,
    state: 'queued',
    waitingOn: { kind: 'thread-busy' },
    failureReason: null,
    payload: { kind: 'inline' },
    systemNotice: null,
    editable: true,
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

describe('queue-merge eligibility and merging', () => {
  it('merges consecutive thread-to-thread rows waiting only on the running turn', () => {
    const first = makeRow({ id: 'q1' });
    const second = makeRow({
      id: 'q2',
      state: 'waiting',
      waitingOn: null,
      content: [{ type: 'text', text: '[bb message from thread:thr_sender]\n\nSecond @thread:thr_ref', mentions: [{ start: 44, end: 59, resource: { kind: 'thread', threadId: 'thr_ref', projectId: 'proj_example', label: 'Ref' } }] }],
    });
    expect(findAutoMergePair([first, second])).toEqual([first, second]);
    const input = mergedThreadInput(first, second);
    expect(input).toEqual([{
      type: 'text',
      text: `[bb message from thread:thr_sender]\n\nHello${AUTO_MERGE_SEPARATOR}[bb message from thread:thr_sender]\n\nSecond @thread:thr_ref`,
      mentions: [{
        start: '[bb message from thread:thr_sender]\n\nHello'.length + AUTO_MERGE_SEPARATOR.length + 44,
        end: '[bb message from thread:thr_sender]\n\nHello'.length + AUTO_MERGE_SEPARATOR.length + 59,
        resource: { kind: 'thread', threadId: 'thr_ref', projectId: 'proj_example', label: 'Ref' },
      }],
    }]);
  });

  it('never auto-merges an owner answer to an agent question, which links to its own queue row', () => {
    expect(isAutoMergeEligible(makeRow({ initiator: 'user', origin: 'plugin', originPluginId: 'agent-hub', senderThreadId: null }))).toBe(false);
    expect(isAutoMergeEligible(makeRow({ initiator: 'user', origin: 'app', originPluginId: null, senderThreadId: null }))).toBe(false);
  });

  it('excludes owner rows, all plugin-origin rows (including work-board), and concurrency-limit holds', () => {
    expect(isAutoMergeEligible(makeRow({ initiator: 'user', senderThreadId: null }))).toBe(false);
    expect(isAutoMergeEligible(makeRow({ originPluginId: 'work-board', senderThreadId: null }))).toBe(false);
    expect(isAutoMergeEligible(makeRow({ originPluginId: 'work-board', senderThreadId: 'thr_sender' }))).toBe(false);
    expect(isAutoMergeEligible(makeRow({ originPluginId: 'agent-hub', senderThreadId: null }))).toBe(false);
    expect(isAutoMergeEligible(makeRow({ originPluginId: 'spawn-gate', senderThreadId: null }))).toBe(false);

    const normal = makeRow({ id: 'q1' });
    const held = makeRow({ id: 'q2', state: 'waiting', waitingOn: { kind: 'plugin', pluginId: 'concurrency-limit', reason: '8 of 8 running' } });
    const held2 = makeRow({ id: 'q3', state: 'waiting', waitingOn: { kind: 'plugin', pluginId: 'concurrency-limit', reason: '8 of 8 running' } });
    expect(isAutoMergeEligible(held)).toBe(false);
    expect(findAutoMergePair([normal, held])).toBeNull();
    expect(findAutoMergePair([held, held2])).toBeNull();
  });

  it('excludes scheduled, attachments, hidden parts, failureReason, groupWithNext, and non-adjacent rows', () => {
    expect(isAutoMergeEligible(makeRow({ sendAt: Date.now() + 60_000, state: 'scheduled' }))).toBe(false);
    expect(isAutoMergeEligible(makeRow({ content: [{ type: 'text', text: 'hi', mentions: [] }, { type: 'localFile', path: '/a', name: 'a' }] }))).toBe(false);
    expect(isAutoMergeEligible(makeRow({ content: [{ type: 'text', text: 'hidden', mentions: [], visibility: 'agent-only' }] }))).toBe(false);
    expect(isAutoMergeEligible(makeRow({ failureReason: { kind: 'provider-error', message: 'boom' } as any }))).toBe(false);
    expect(isAutoMergeEligible(makeRow({ groupWithNext: true }))).toBe(false);
    expect(isAutoMergeEligible(makeRow({ id: 'q2' }), makeRow({ id: 'q1', groupWithNext: true }))).toBe(false);

    // Non-adjacent rows separated by an owner row or another sender stay apart.
    const a1 = makeRow({ id: 'q1' });
    const owner = makeRow({ id: 'q_owner', initiator: 'user', senderThreadId: null });
    const other = makeRow({ id: 'q_other', senderThreadId: 'thr_other' });
    const a2 = makeRow({ id: 'q2' });
    expect(findAutoMergePair([a1, owner, a2])).toBeNull();
    expect(findAutoMergePair([a1, other, a2])).toBeNull();
  });

  it('excludes differing delivery settings and respects shared displayQueueOrder', () => {
    const base = makeRow({ id: 'q1' });
    expect(canAutoMergePair(base, makeRow({ id: 'q2', model: 'model-b' }))).toBe(false);
    expect(canAutoMergePair(base, makeRow({ id: 'q2', reasoningLevel: 'high' }))).toBe(false);
    expect(canAutoMergePair(base, makeRow({ id: 'q2', permissionMode: 'full' }))).toBe(false);
    expect(canAutoMergePair(base, makeRow({ id: 'q2', serviceTier: 'priority' }))).toBe(false);

    const scheduled = makeRow({ id: 'q_sched', sendAt: Date.now() + 60_000, state: 'scheduled' });
    const later = makeRow({ id: 'q2' });
    // In displayQueueOrder, scheduled moves to the end, making q1 and q2 adjacent.
    expect(findAutoMergePair(displayQueueOrder([base, scheduled, later]))).toEqual([base, later]);
  });

  it('enforces MAX_MERGED_CHARS and MAX_MERGED_PARTS bounds', () => {
    const big = makeRow({ id: 'q1', content: [{ type: 'text', text: 'a'.repeat(MAX_MERGED_CHARS - 10), mentions: [] }] });
    const small = makeRow({ id: 'q2', content: [{ type: 'text', text: 'b'.repeat(20), mentions: [] }] });
    expect(canAutoMergePair(big, small)).toBe(false);

    const tenParts = Array.from({ length: MAX_MERGED_PARTS }, (_, i) => `msg ${i}`).join(AUTO_MERGE_SEPARATOR);
    const fullRow = makeRow({ id: 'q1', content: [{ type: 'text', text: tenParts, mentions: [] }] });
    const extraRow = makeRow({ id: 'q2', content: [{ type: 'text', text: 'msg 10', mentions: [] }] });
    expect(canAutoMergePair(fullRow, extraRow)).toBe(false);
  });
});
