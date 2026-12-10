import type { BbPluginApi, MessageDispatchHookContext, MessageDispatchHookDecision } from "@get-bb/plugin-sdk";
import { errorMessage } from "../shared/errors";
import { isSideChatShapedThread } from "../shared/side-chat";
import { notifyThread, QUEUED_NOTICE_SEPARATOR, withPluginHeader } from "../steer";

type Row = MessageDispatchHookContext["queuedMessages"][number];
type Wait = Extract<MessageDispatchHookDecision, { action: "wait" }>;

const READ_DEADLINE_MS = 1_000;
const VERIFY_DELAY_MS = 60_000;
const BOOKED = "Work Board is waiting for the thread's booked retry";
const VERIFY = "Work Board is verifying whether the thread has a booked retry";
const PARENT_LINE = "Work Board is holding a notice for failed child ";
const FALLBACK = [1, 2, 4, 8, 15].map(minutes => ({
  delay: minutes * 60_000,
  reason: `${BOOKED} (recheck interval: ${minutes} min)`,
}));

/** Every reason this hook can return, for the check against the host's wait reason limit. */
export const RECOVERY_WAIT_REASONS: readonly string[] = [BOOKED, VERIFY, ...FALLBACK.map(step => step.reason)];

function isBooked(row: Row): row is Row & { payload: Extract<Row["payload"], { kind: "retry" }> } {
  // The SDK omits separately claimed rows. A due row still counts while it is listed.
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
    bb.log.warn(`Recovery queue lookup failed for ${threadId}: ${errorMessage(error)}`);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export function registerRecoveryWait(bb: BbPluginApi): (ctx: MessageDispatchHookContext) => Promise<Wait | undefined> {
  const db = bb.storage.database();
  const recorded = db.prepare<[string, string]>(`INSERT OR IGNORE INTO recovery_parent_notices(thread_id, retry_of_turn_request_id) VALUES (?, ?)`);
  const verifying = new Map<string, { pending: number }>();
  const held = new Map<string, Set<string>>();
  const reporting = new Set<string>();
  const retrySchedules = new Map<string, string>();

  function holdReason(row: Row): string | undefined {
    const wait = row.waitingOn;
    if (row.originPluginId === bb.pluginId && row.payload.kind !== "retry" && wait?.kind === "plugin" && wait.pluginId === bb.pluginId
      && (wait.reason === BOOKED || wait.reason === VERIFY || FALLBACK.some(step => step.reason === wait.reason))) return wait.reason;
    return undefined;
  }

  function add(row: Row) {
    const ids = held.get(row.threadId) ?? new Set<string>();
    ids.add(row.id);
    held.set(row.threadId, ids);
  }

  function remove(row: Row) {
    const ids = held.get(row.threadId);
    ids?.delete(row.id);
    if (ids?.size === 0) forget(row.threadId);
  }

  function forget(threadId: string) {
    held.delete(threadId);
    retrySchedules.delete(threadId);
  }

  function resetVerification(threadId: string) {
    // An SDK read from the previous failure cannot decide admission for the new thread state.
    verifying.delete(threadId);
  }

  function canReport(row: Row) {
    const reason = holdReason(row);
    if (!reason || reason === VERIFY) return false;
    const body = row.content.length === 1 && row.content[0]?.type === "text" ? row.content[0].text : "";
    // Parent lines can merge with one another. Only a row carrying an ordinary notice can notify the next parent up.
    const header = withPluginHeader(bb.pluginId, "");
    return !body.startsWith(header) || body.slice(header.length).split(QUEUED_NOTICE_SEPARATOR).some(part => !part.startsWith(PARENT_LINE));
  }

  async function report(threadId: string) {
    if (reporting.has(threadId)) return;
    reporting.add(threadId);
    try {
      const child = await bb.sdk.threads.get({ threadId });
      if (child.status !== "error" || !child.parentThreadId || child.parentNotifications === "off") return;
      const parent = await bb.sdk.threads.get({ threadId: child.parentThreadId });
      if (parent.id === child.id || isSideChatShapedThread(parent) || parent.archivedAt != null || parent.deletedAt != null || parent.status === "stopping") return;
      // Reconfirm the persisted hold and booking after resolving the recipient, then reserve the episode before transport.
      const rows = await observeQueue(bb, threadId);
      if (!rows?.some(canReport)) return;
      const retry = rows.find(isBooked);
      if (!retry || !recorded.run(threadId, retry.payload.retryOfTurnRequestId).changes) return;
      await notifyThread(bb, parent.id, `${PARENT_LINE}${threadId} while its retry is booked.`);
    } catch (error) {
      // A transport failure can mean the parent accepted the line. Leave the durable reservation in place.
      bb.log.warn(`Recovery parent notice failed for ${threadId}: ${errorMessage(error)}`);
    } finally {
      reporting.delete(threadId);
    }
  }

  function recheck() {
    void bb.experimental_hooks.recheck("message.dispatch").catch((error: unknown) => {
      bb.log.warn(`Recovery recheck failed: ${errorMessage(error)}`);
    });
  }

  bb.events.on("message.queued", ({ entry }) => {
    if (holdReason(entry)) {
      add(entry);
      if (canReport(entry)) void report(entry.threadId);
    } else {
      remove(entry);
      if (entry.payload.kind !== "retry" || !held.has(entry.threadId)) return;
      const schedule = JSON.stringify([entry.id, entry.sendAt, isBooked(entry)]);
      if (retrySchedules.get(entry.threadId) === schedule) return;
      retrySchedules.set(entry.threadId, schedule);
      recheck();
    }
  });
  bb.events.on("message.cancelled", ({ entry }) => {
    remove(entry);
    if (entry.payload.kind === "retry" && held.has(entry.threadId)) {
      retrySchedules.delete(entry.threadId);
      recheck();
    }
  });
  bb.events.on("message.dispatched", ({ entry }) => remove(entry));
  bb.events.on("thread.active", ({ thread }) => resetVerification(thread.id));
  bb.events.on("thread.idle", ({ thread }) => {
    resetVerification(thread.id);
    if (held.has(thread.id)) recheck();
  });
  for (const event of ["thread.archived", "thread.deleted"] as const) {
    bb.events.on(event, ({ thread }) => {
      resetVerification(thread.id);
      forget(thread.id);
    });
  }

  // Recover only our holds once the SDK is available. Core owns the due timer and coalesces recheck walks.
  bb.background.service("recover-retry-waits", {
    async start(signal) {
      const rows = await bb.sdk.threads.queue.list({ waitHolder: `plugin:${bb.pluginId}`, signal });
      if (signal.aborted) return;
      for (const row of rows) {
        if (!holdReason(row)) continue;
        add(row);
        if (canReport(row)) void report(row.threadId);
      }
      if (held.size) recheck();
    },
  });

  return async (ctx) => {
    if (ctx.attempt !== "start-turn" || ctx.thread.status !== "error") return;
    if (ctx.queuedMessages.length
      ? !ctx.queuedMessages.every(row => row.originPluginId === bb.pluginId && row.payload.kind !== "retry")
      : ctx.originPluginId !== bb.pluginId) return;

    const threadId = ctx.thread.id;
    const verification = verifying.get(threadId) ?? { pending: 0 };
    verification.pending++;
    verifying.set(threadId, verification);
    const rows = await observeQueue(bb, threadId);
    if (verifying.get(threadId) !== verification) {
      // The thread can already be in error again, so decide against its current state on a new pass.
      return { action: "wait", reason: VERIFY, sendAt: Date.now() + READ_DEADLINE_MS };
    }
    if (--verification.pending === 0) verifying.delete(threadId);
    const now = Date.now();
    if (!rows) return { action: "wait", reason: VERIFY, sendAt: now + VERIFY_DELAY_MS };
    const retries = rows.filter(isBooked);
    if (!retries.length) return;
    const next = Math.min(...retries.map(row => row.sendAt ?? now));
    if (next > now) return { action: "wait", reason: BOOKED, sendAt: next };

    // Core keeps the hook's deadline separately from the visible sendAt and updates updatedAt on claim.
    // The persisted wait reason carries the fallback step through the next attempt and a plugin restart.
    const previousStep = Math.max(-1, ...ctx.queuedMessages.map(row => {
      const reason = holdReason(row);
      return FALLBACK.findIndex(step => step.reason === reason);
    }));
    const nextStep = FALLBACK[Math.min(previousStep + 1, FALLBACK.length - 1)]!;
    return { action: "wait", reason: nextStep.reason, sendAt: now + nextStep.delay };
  };
}
