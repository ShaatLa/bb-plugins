import type { BbPluginApi } from '@get-bb/plugin-sdk';

export type QueueRow = Awaited<ReturnType<BbPluginApi['sdk']['threads']['queue']['list']>>[number];

export const visibleQueueText = (row: Pick<QueueRow, 'content'>) =>
  row.content.flatMap(part => part.type === 'text' && part.visibility !== 'agent-only' ? [part.text] : []).join('\n');

export const landsInChat = (row: QueueRow) => row.payload?.kind !== 'retry' && !row.systemNotice && !row.senderThreadId &&
  (!row.originPluginId || ['agent-hub', 'answers'].includes(row.originPluginId));
