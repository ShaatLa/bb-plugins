import { MARKDOWN_LINK } from "./questions.js";

// A whole link, with the target grammar of question validation; the first group is the label.
const LABELLED_LINK = new RegExp(String.raw`\[([^\]]*)` + MARKDOWN_LINK.source, "g");

/** A title shortened to `max` characters with an ellipsis, cut at a word boundary (inside the word when there is only one). */
export function truncateTitle(title: string, max: number): string {
  if (title.length <= max) return title;
  const head = title.slice(0, max - 1);
  const at = /\s/.test(title[max - 1]!) ? head.length : head.search(/\s\S*$/);
  return `${(at > 0 ? head.slice(0, at) : head).trimEnd()}…`;
}

/** How a note names a question: one line, a Markdown link reduced to its label, at most 60 characters. */
export function firstWords(text: string, max = 60): string {
  return truncateTitle(text.replace(LABELLED_LINK, "$1").replace(/\s+/g, " ").trim(), max);
}
