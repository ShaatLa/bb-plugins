import { fromMarkdown } from 'mdast-util-from-markdown';

type Node = { type: string; value?: string; children?: Node[]; position?: { start: { offset?: number }; end: { offset?: number } } };
const THREAD_URL = /\bhttps?:\/\/[^\s/]+(?:\/projects\/[\w-]+)?\/threads\/(thr_[A-Za-z0-9_-]+)(?:\?msg=(\d+))?(?![\w/])/g;
// The hidden marker Work Board puts on the messages it sends.
const MARKER = /^<!-- work-board-[\w-]+:[^>]*-->\s*$/;

/** A sent message as Markdown for bb's renderer: its HTML reads as pasted, and a pasted thread link as that thread's mention pill. */
export function sentMarkdown(text: string): string {
  // The parser drops a byte order mark, which would shift its offsets.
  text = text.replace(/^\uFEFF/, '');
  // The Markdown bb lends plugins renders raw HTML and has no switch for that. A real parser finds each piece of HTML,
  // leaving code as written.
  for (;;) {
    const edits: { start: number; end: number; text: string }[] = [];
    let html = false;
    const walk = (node: Node, linked: boolean) => {
      const start = node.position?.start.offset, end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) {
        if (node.type === 'html') {
          html = true;
          edits.push({ start, end, text: MARKER.test(node.value!) ? '' : literal(text.slice(start, end), node.value!) });
        // A thread URL inside a Markdown link or autolink stays that link's text.
        } else if (node.type === 'text' && !linked) {
          const source = text.slice(start, end), next = source.replace(THREAD_URL, (_, id: string, seq?: string) => `@thread:${id}${seq ? `#msg=${seq}` : ''}`);
          if (next !== source) edits.push({ start, end, text: next });
        }
      }
      node.children?.forEach(child => walk(child, linked || node.type === 'link'));
    };
    walk(fromMarkdown(text) as Node, false);
    for (const edit of edits.reverse()) text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
    // Escaping a block of HTML turns it into a paragraph, which can turn what followed it (indented code) into HTML: parse again.
    if (!html) return text;
  }
}
// Escapes every punctuation mark of the HTML, after the quote or list prefix each line has in the source. Leading spaces and
// blank lines become non-breaking spaces, which Markdown reads neither as indented code nor as the paragraph's end.
function literal(source: string, value: string) {
  const html = value.split(/\r\n?|\n/);
  return source.split(/\r\n?|\n/).map((line, i) => {
    const part = html[i] ?? '';
    const kept = part.replace(/^[ \t]+/, space => '\u00a0'.repeat(space.length)) || '\u00a0';
    return line.slice(0, Math.max(0, line.length - part.length)) + kept.replace(/[!-/:-@[-`{-~]/g, '\\$&');
  }).join('\n');
}
