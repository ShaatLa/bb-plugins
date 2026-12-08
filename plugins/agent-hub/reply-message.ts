// The Markdown message a quote reply or a reply pool sends; shared so the Inbox can show it before ingest catches up.
export function buildReplyMessage(entries: readonly {quote:string;note:string}[]): string {
  const message = entries.filter(({quote,note}) => quote || note.trim()).map(({quote,note}) => {
    if (quote.length > 20000) throw new Error('Quote exceeds 20,000 characters');
    if (!quote) return note;
    const quoted = quote.split('\n').map(line=>line ? '> '+line : '>').join('\n');
    return quoted + (note ? '\n\n'+note : '');
  }).join('\n\n');
  if (message.length > 32000) throw new Error('Message exceeds 32,000 characters — split the pool');
  return message;
}

export const WHOLE_MESSAGE_QUOTE_LIMIT = 1500;
export const WHOLE_MESSAGE_EXCERPT_LIMIT = 600;
export function formatWholeMessageQuote(text: string, ref?: { threadId: string; seq: number | null }): string {
  const trimmed = text.trim();
  if (trimmed.length <= WHOLE_MESSAGE_QUOTE_LIMIT) return trimmed;
  const prefix = trimmed.slice(0, WHOLE_MESSAGE_EXCERPT_LIMIT);
  let end = prefix.lastIndexOf('\n\n');
  if (end < 300) {
    end = -1;
    for (const match of prefix.matchAll(/[.!?](?= )|\n/g)) if (match.index >= 300) end = match.index + 1;
  }
  if (end < 300) {
    end = -1;
    for (const match of prefix.matchAll(/\s/g)) if (match.index >= 200) end = match.index;
  }
  let excerpt = prefix.slice(0, end < 0 ? 600 : end).trimEnd();
  let fence: string | null = null;
  for (const line of excerpt.split('\n')) {
    const match = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (match) { if (!fence) fence = match[1]; else if (match[1][0] === fence[0] && match[1].length >= fence.length) fence = null; }
  }
  if (fence) excerpt += '\n' + fence;
  return excerpt + '\n…' + (ref ? ` @thread:${ref.threadId}${ref.seq != null ? `#msg=${ref.seq}` : ''}` : '');
}

// The leading '> ' block of a quote reply: its text without the markers, and the block's length in the message.
export function extractLeadingQuote(text: string) {
  const block = /^(?:>.*(?:\r?\n|$))+/.exec(text)?.[0];
  if (!block) return null;
  const quote = block.split(/\r?\n/).map(line => line.replace(/^> ?/, '')).join('\n').trim();
  return quote ? { quote, length: block.length } : null;
}
// shortcut: matches by text (exact, or a quote of at least 10 characters inside a question), as the stored answer carries no link to its question; upgrade if ingest records one.
export const quoteMatchesAsk = (quote: string, askQuestion: string) => askQuestion.trim() === quote || (quote.length >= 10 && askQuestion.includes(quote));
