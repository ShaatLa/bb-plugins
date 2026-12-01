import type { BbPluginApi, MessageDispatchHookContext } from "@get-bb/plugin-sdk";

type Row = MessageDispatchHookContext["queuedMessages"][number];

// Match Work Board's recovery gate and the Slots port.
const READ_DEADLINE_MS = 1_000;
const VERIFY_DELAY_MS = 60_000;
const BOOKED = "Process Journal is waiting for the thread's booked retry";
const VERIFY = "Process Journal is verifying whether the thread has a booked retry";
const FALLBACK = [1, 2, 4, 8, 15].map(minutes => ({
  delay: minutes * 60_000,
  reason: `${BOOKED} (recheck interval: ${minutes} min)`,
}));

function isBooked(row: Row): boolean {
  // The SDK omits separately claimed retries. A due retry counts while listed.
  return row.payload.kind === "retry" && row.state !== "failed_exhausted" && row.waitingOn?.kind !== "superseded";
}

async function observeQueue(bb: BbPluginApi, threadId: string): Promise<Row[] | undefined> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("queue lookup timed out"));
        controller.abort();
      }, READ_DEADLINE_MS);
    });
    return await Promise.race([bb.sdk.threads.queuedMessages.list({ threadId, signal: controller.signal }), deadline]);
  } catch (error) {
    bb.log.warn(`Recovery queue lookup failed for ${threadId}: ${String(error)}`);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export function registerRecoveryWait(bb: BbPluginApi) {
  const verifying = new Map<string, { pending: number }>();
  const held = new Map<string, Set<string>>();
  const retrySchedules = new Map<string, string>();

  function isOwnNotice(row: Row): boolean {
    return row.originPluginId === bb.pluginId && row.payload.kind !== "retry";
  }

  function holdReason(row: Row): string | undefined {
    const wait = row.waitingOn;
    if (isOwnNotice(row) && wait?.kind === "plugin" && wait.pluginId === bb.pluginId
      && (wait.reason === BOOKED || wait.reason === VERIFY || FALLBACK.some(step => step.reason === wait.reason))) return wait.reason;
    return undefined;
  }

  function add(row: Row) {
    const ids = held.get(row.threadId) ?? new Set<string>();
    ids.add(row.id);
    held.set(row.threadId, ids);
  }

  function forget(threadId: string) {
    held.delete(threadId);
    retrySchedules.delete(threadId);
  }

  function remove(row: Row) {
    const ids = held.get(row.threadId);
    ids?.delete(row.id);
    if (ids?.size === 0) forget(row.threadId);
  }

  function recheck() {
    void bb.experimental_hooks.recheck("message.dispatch").catch((error: unknown) => {
      bb.log.warn(`Recovery recheck failed: ${String(error)}`);
    });
  }

  bb.events.on("message.queued", ({ entry }) => {
    if (holdReason(entry)) { add(entry); return; }
    remove(entry);
    if (entry.payload.kind !== "retry" || !held.has(entry.threadId)) return;
    const schedule = JSON.stringify([entry.id, entry.sendAt, isBooked(entry)]);
    if (retrySchedules.get(entry.threadId) === schedule) return;
    retrySchedules.set(entry.threadId, schedule);
    recheck();
  });
  bb.events.on("message.cancelled", ({ entry }) => {
    remove(entry);
    if (entry.payload.kind === "retry" && held.has(entry.threadId)) {
      retrySchedules.delete(entry.threadId);
      recheck();
    }
  });
  bb.events.on("message.dispatched", ({ entry }) => remove(entry));
  bb.events.on("thread.active", ({ thread }) => { verifying.delete(thread.id); });
  bb.events.on("thread.idle", ({ thread }) => {
    verifying.delete(thread.id);
    if (held.has(thread.id)) recheck();
  });
  for (const event of ["thread.archived", "thread.deleted"] as const) {
    bb.events.on(event, ({ thread }) => {
      verifying.delete(thread.id);
      forget(thread.id);
    });
  }

  // BB persists the holds and owns the due timer. Hydration restores event-driven rechecks.
  bb.background.service("recover-retry-waits", {
    async start(signal) {
      const rows = await bb.sdk.threads.queue.list({ waitHolder: `plugin:${bb.pluginId}`, signal });
      if (signal.aborted) return;
      for (const row of rows) if (holdReason(row)) add(row);
      if (held.size) recheck();
    },
  });

  bb.experimental_hooks.on("message.dispatch", async ctx => {
    if (ctx.attempt !== "start-turn" || ctx.thread.status !== "error") return { action: "proceed" };
    if (ctx.queuedMessages.length ? !ctx.queuedMessages.every(isOwnNotice) : ctx.originPluginId !== bb.pluginId) return { action: "proceed" };

    const threadId = ctx.thread.id;
    const verification = verifying.get(threadId) ?? { pending: 0 };
    verification.pending++;
    verifying.set(threadId, verification);
    const rows = await observeQueue(bb, threadId);
    if (verifying.get(threadId) !== verification) {
      // The thread may already have failed again. Recheck with the current dispatch context.
      return { action: "wait", reason: VERIFY, sendAt: Date.now() + READ_DEADLINE_MS };
    }
    if (--verification.pending === 0) verifying.delete(threadId);
    const now = Date.now();
    if (!rows) return { action: "wait", reason: VERIFY, sendAt: now + VERIFY_DELAY_MS };
    const retries = rows.filter(isBooked);
    if (!retries.length) return { action: "proceed" };
    const next = Math.min(...retries.map(row => row.sendAt ?? now));
    if (next > now) return { action: "wait", reason: BOOKED, sendAt: next };

    // The persisted wait reason carries the fallback step across attempts and reloads.
    const previousStep = Math.max(-1, ...ctx.queuedMessages.map(row => {
      const reason = holdReason(row);
      return FALLBACK.findIndex(step => step.reason === reason);
    }));
    const step = FALLBACK[Math.min(previousStep + 1, FALLBACK.length - 1)]!;
    return { action: "wait", reason: step.reason, sendAt: now + step.delay };
  });
}
