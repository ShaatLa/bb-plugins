import type { QueueRow } from './queue-message';

export const isScheduled = (row: QueueRow) => !!row.sendAt && row.sendAt > Date.now();

export const displayQueueOrder = (rows: QueueRow[]) => [
  ...rows.filter(row => !isScheduled(row)),
  ...rows.filter(isScheduled).sort((a, b) => a.sendAt! - b.sendAt!),
];

export function flattenTextParts(row: QueueRow) {
  let text = '';
  const mentions = row.content.flatMap((part, index) => {
    if (part.type !== 'text') return [];
    if (index) text += '\n';
    const offset = text.length;
    text += part.text;
    return part.mentions.map(mention => ({ ...mention, start: mention.start + offset, end: mention.end + offset }));
  });
  return { text, mentions };
}
