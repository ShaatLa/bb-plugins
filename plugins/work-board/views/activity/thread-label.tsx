import type { ReactNode } from "react";
import { parseThreadRef } from "../../shared/thread-ref";

/** About 40 characters is under two thirds of a 390 px phone row at text-xs, so a name stays on one line beside its sentence. */
export const THREAD_NAME_MAX = 40;

/** A title shortened to `max` characters with an ellipsis, cut at a word boundary (inside the word when there is only one). */
export function truncateTitle(title: string, max = THREAD_NAME_MAX): string {
  if (title.length <= max) return title;
  const head = title.slice(0, max - 1);
  const at = /\s/.test(title[max - 1]!) ? head.length : head.search(/\s\S*$/);
  return `${(at > 0 ? head.slice(0, at) : head).trimEnd()}…`;
}

export const threadName = (id: string): ReactNode => id;

/** A thread's title (full text in the tooltip) where it is known, else the id as given; plain text, for a caller that wraps it in its own control. */
export const threadText = (titles: ReadonlyMap<string, string>) => (id: string): ReactNode => {
  const title = titles.get(id);
  return title === undefined ? id : <span title={title}>{truncateTitle(title)}</span>;
};

/** Like `threadText`, but a thread id becomes a quiet button that opens the thread; any other actor (a service name) stays text. */
export const threadNamer = (titles: ReadonlyMap<string, string>, open: (id: string) => void) => (id: string): ReactNode => {
  if (parseThreadRef(id)?.label !== "") return id;
  const title = titles.get(id);
  return <button type="button" title={title} className="inline p-0 text-left hover:underline" onClick={() => open(id)}>{title === undefined ? id : truncateTitle(title)}</button>;
};
