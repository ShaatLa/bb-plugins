import { useEffect, useRef, useState } from "react";
import { errorMessage } from "../../shared/errors.js";
import { useTasksQuery } from "../../shell/data.js";

/** "today" and "yesterday" follow the clock; a date is a local calendar day, `YYYY-MM-DD`. */
export type TransitionDay = "today" | "yesterday" | (string & {});

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isTransitionDay(value: unknown): value is TransitionDay {
  if (value === "today" || value === "yesterday") return true;
  const match = typeof value === "string" ? DATE.exec(value) : null;
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

function isoDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** The local calendar day a choice means at `now`. */
export function resolveTransitionDay(day: TransitionDay, now: Date): string {
  if (day !== "today" && day !== "yesterday") return day;
  return isoDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (day === "yesterday" ? 1 : 0)));
}

/** Local midnight to the next local midnight, as UTC instants. The next day is a calendar step, so a 23 or 25 hour day keeps its edges. */
export function transitionInterval(date: string): { from: string; to: string } {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return {
    from: new Date(year, month - 1, day).toISOString(),
    to: new Date(year, month - 1, day + 1).toISOString(),
  };
}

export function transitionDayLabel(day: TransitionDay, now: Date): string {
  if (day === "today") return "Today";
  if (day === "yesterday") return "Yesterday";
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  return new Date(year, month - 1, date).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(year === now.getFullYear() ? {} : { year: "numeric" }) });
}

/** The clock of the browser: renders again at the next local midnight and when the tab comes back. */
export function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      clearTimeout(timer);
      const current = new Date();
      setNow(current);
      const midnight = new Date(current.getFullYear(), current.getMonth(), current.getDate() + 1);
      timer = setTimeout(tick, Math.max(1_000, midnight.getTime() - current.getTime() + 50));
    };
    tick();
    const wake = () => { if (document.visibilityState !== "hidden") tick(); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
    };
  }, []);
  return now;
}

interface TransitionResult {
  key: string;
  ids?: Set<string>;
  error?: string;
}

/**
 * The cards with a confirmed status change on the chosen day, into one of `statuses` when any. Every start of a selection (a new
 * day, project or destinations, or the same one chosen again after it was cleared) is its own attempt: `ids` and `error` belong to
 * the attempt that asked for them and stay undefined and null until its own answer arrives, so a result or error of an earlier
 * attempt, or a late answer to it, is never shown.
 */
export function useStatusTransitions(day: TransitionDay | undefined, projectId: string | null, statuses: readonly string[]) {
  const now = useNow();
  const date = day === undefined ? null : resolveTransitionDay(day, now);
  const selection = JSON.stringify([date, projectId, [...statuses].sort()]);
  const attempt = useRef({ selection: "", active: false, number: 0 });
  if (date === null) attempt.current.active = false;
  else if (!attempt.current.active || attempt.current.selection !== selection) attempt.current = { selection, active: true, number: attempt.current.number + 1 };
  const key = `${selection}#${attempt.current.number}`;
  const lastRead = useRef<TransitionResult | null>(null);
  const query = useTasksQuery<TransitionResult>(
    async (rpc) => {
      try {
        // Never joins a read another attempt left in flight: a selection chosen again waits for a read of its own.
        const { taskIds } = await (rpc.callUncached ?? rpc.call)("listStatusTransitions", {
          ...transitionInterval(date!),
          ...(projectId === null ? {} : { projectId }),
          ...(statuses.length > 0 ? { statuses: [...statuses] } : {}),
        });
        return (lastRead.current = { key, ids: new Set(taskIds) });
      } catch (error) {
        // A failed refresh of the same attempt keeps the cards it read before; the error is shown with them.
        return { key, error: errorMessage(error), ...(lastRead.current?.key === key ? { ids: lastRead.current.ids } : {}) };
      }
    },
    ["tasks:changed", "projects:changed"],
    [key],
    { enabled: date !== null, projectId: projectId ?? undefined },
  );
  const result = date !== null && query.data?.key === key ? query.data : undefined;
  return { date, ids: result?.ids, error: result?.error ?? null, refresh: query.refresh };
}
