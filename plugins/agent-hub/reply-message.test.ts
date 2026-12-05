import { describe, expect, it } from 'vitest';
import { buildReplyMessage, formatWholeMessageQuote, WHOLE_MESSAGE_QUOTE_LIMIT, WHOLE_MESSAGE_EXCERPT_LIMIT } from './reply-message';

describe('whole message quotes', () => {
  const ref = { threadId: 'thr_example', seq: 42 };
  it('quotes short messages in full', () => {
    expect(formatWholeMessageQuote(' x ')).toBe('x');
    expect(formatWholeMessageQuote('x'.repeat(WHOLE_MESSAGE_QUOTE_LIMIT))).toHaveLength(WHOLE_MESSAGE_QUOTE_LIMIT);
  });
  it('prefers paragraph, sentence and word boundaries', () => {
    for (const boundary of ['\n\n', '. ', ' ']) {
      const quote = formatWholeMessageQuote('a'.repeat(350) + boundary + 'b'.repeat(1500), ref);
      expect(quote).toContain('\n… @thread:thr_example#msg=42');
      expect(quote.indexOf('\n…')).toBeLessThanOrEqual(WHOLE_MESSAGE_EXCERPT_LIMIT);
    }
  });
  it('closes open fences and uses a thread reference without a sequence', () => {
    const quote = formatWholeMessageQuote('```js\n' + 'x'.repeat(1600), { threadId: 'thr_example', seq: null });
    expect(quote).toContain('\n```\n… @thread:thr_example');
    expect(buildReplyMessage([{ quote, note:'Answer' }])).toContain('> … @thread:thr_example\n\nAnswer');
  });
});
