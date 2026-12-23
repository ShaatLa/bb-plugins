const INVALIDATION_CHANNELS = [
  "tasks:changed",
  "projects:changed",
  "settings:changed",
  "comments:changed",
  "threads:changed",
  "prs:changed",
  "locks:changed",
  "badge:changed",
] as const;

export type InvalidationChannel = (typeof INVALIDATION_CHANNELS)[number];

export interface TaskSignal {
  channel: InvalidationChannel;
  taskId: string | null;
}

const SIGNAL_BATCH_MS = 50;

function payloadString(payload: unknown, key: "taskId" | "projectId"): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const value: unknown = Reflect.get(payload, key);
  return typeof value === "string" ? value : null;
}

export function signalTaskIds(
  signals: readonly TaskSignal[],
  channel: InvalidationChannel,
): string[] {
  const ids = new Set<string>();
  for (const signal of signals) {
    if (signal.channel === channel && signal.taskId !== null) {
      ids.add(signal.taskId);
    }
  }
  return [...ids];
}

interface TaskSignalSchedulerHost {
  channels: () => readonly InvalidationChannel[];
  relevantTaskIds: () => readonly string[] | undefined;
  /** The one project whose cards the query reads, when it reads only one. */
  projectId?: () => string | undefined;
  isHidden: () => boolean;
  setTimer: (callback: () => void, delayMs: number) => () => void;
  signalDelayMs?: (channel: InvalidationChannel) => number;
  refetch: () => void;
  refetchAfterFetch: () => void;
  preparePatch: (signals: TaskSignal[]) => (() => Promise<void>) | null;
}

interface TaskSignalScheduler {
  push: (channel: InvalidationChannel, payload: unknown) => void;
  flush: () => void;
  trackFetch: (start: () => Promise<void>) => Promise<void>;
  dispose: () => void;
}

export function createTaskSignalScheduler(
  host: TaskSignalSchedulerHost,
): TaskSignalScheduler {
  let pending = new Map<string, TaskSignal>();
  let cancelTimer: (() => void) | null = null;
  let timerDelay = SIGNAL_BATCH_MS;
  let inFlight = 0;
  let refetchQueued = false;
  let latestFetch: Promise<void> = Promise.resolve();
  let patchChain: Promise<void> = Promise.resolve();

  const clearTimer = () => {
    cancelTimer?.();
    cancelTimer = null;
  };

  const handle = (signals: TaskSignal[]) => {
    const patch = signals.some((signal) => signal.taskId === null)
      ? null
      : host.preparePatch(signals);
    if (patch === null) {
      if (inFlight > 0) {
        refetchQueued = true;
      } else {
        host.refetch();
      }
      return;
    }
    const fetchInFlight = latestFetch;
    patchChain = patchChain.then(async () => {
      await fetchInFlight.catch(() => undefined);
      await patch();
    });
  };

  const flush = () => {
    clearTimer();
    if (host.isHidden()) return;
    const batch = [...pending.values()];
    pending = new Map();
    if (batch.length > 0) handle(batch);
  };

  return {
    push(channel, payload) {
      if (!host.channels().includes(channel)) return;
      const scope = host.projectId?.();
      const named = payloadString(payload, "projectId");
      // Only a task event names the project of the card it is about; one without a project still passes.
      if (channel === "tasks:changed" && scope !== undefined && named !== null && named !== scope) return;
      const taskId = payloadString(payload, "taskId");
      const relevant = host.relevantTaskIds();
      if (
        relevant !== undefined &&
        taskId !== null &&
        !relevant.includes(taskId)
      ) {
        return;
      }
      pending.set(`${channel}\n${taskId ?? ""}`, { channel, taskId });
      const delay = host.signalDelayMs === undefined ? SIGNAL_BATCH_MS
        : Math.min(...[...pending.values()].map((signal) => host.signalDelayMs!(signal.channel)));
      // Throttle, not debounce: a steady event stream must not postpone a scheduled flush forever.
      if (cancelTimer !== null && delay >= timerDelay) return;
      clearTimer();
      timerDelay = delay;
      cancelTimer = host.setTimer(flush, delay);
    },
    flush,
    trackFetch(start) {
      inFlight += 1;
      const fetching = start().finally(() => {
        inFlight -= 1;
        if (inFlight > 0 || !refetchQueued) return;
        refetchQueued = false;
        host.refetchAfterFetch();
      });
      latestFetch = fetching;
      return fetching;
    },
    dispose() {
      clearTimer();
      pending = new Map();
    },
  };
}
