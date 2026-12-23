import type { ReactNode } from "react";
import { truncateTitle } from "../../shared/first-words";
import { parseThreadRef } from "../../shared/thread-ref";

/** About 40 characters is under two thirds of a 390 px phone row at text-xs, so a name stays on one line beside its sentence. */
export const THREAD_NAME_MAX = 40;

export const threadName = (id: string): ReactNode => id;

/** A thread's title (full text in the tooltip) where it is known, else the id as given; plain text, for a caller that wraps it in its own control. */
export const threadText = (titles: ReadonlyMap<string, string>) => (id: string): ReactNode => {
  const title = titles.get(id);
  return title === undefined ? id : <span title={title}>{truncateTitle(title, THREAD_NAME_MAX)}</span>;
};

/** Like `threadText`, but a thread id becomes a quiet button that opens the thread; any other actor (a service name) stays text. */
export const threadNamer = (titles: ReadonlyMap<string, string>, open: (id: string) => void) => (id: string): ReactNode => {
  if (parseThreadRef(id)?.label !== "") return id;
  const title = titles.get(id);
  return <button type="button" title={title} className="inline p-0 text-left hover:underline" onClick={() => open(id)}>{title === undefined ? id : truncateTitle(title, THREAD_NAME_MAX)}</button>;
};
