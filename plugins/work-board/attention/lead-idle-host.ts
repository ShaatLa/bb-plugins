/**
 * The host facts behind a stopped lead: the session's own state, its last turn, and everything that could still wake it.
 * Every read that fails, is cut short or runs past a bound answers "unknown", which never proves that a lead is idle.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { deliveredTexts } from "../shared/delivered-texts";
import { errorMessage } from "../shared/errors";
import { isSideChatShapedThread } from "../shared/side-chat";
import { isLeadIdleText, isLeadReminderText } from "../notices/lead-idle-text";

export type ListedThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];

/** Bounds of one walk over a lead's sessions; past them the answer is unknown. */
export const WALK_LIMITS = { threads: 1000, depth: 32, page: 200 };
const EVENT_PAGE = 100;
const EVENT_PAGES = 5;
const READ_TIMEOUT_MS = 10_000;

const slotsStatusSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    pools: z.array(z.object({
      pool: z.string(),
      leases: z.array(z.object({ holderThreadId: z.string().nullish(), ownerThreadId: z.string().nullish() })),
      queue: z.array(z.object({ threadId: z.string().nullish() })),
    })),
  }),
});
const hubSchema = z.object({ asking: z.array(z.string()) });

/** Reads of other plugins, each made at most once and shared by every lead of one sweep. Null means unknown. */
export interface PluginWaits {
  slots(): Promise<ReadonlySet<string> | null>;
  asking(): Promise<ReadonlySet<string> | null>;
}

export function pluginWaits(bb: BbPluginApi): PluginWaits {
  let installed: Promise<ReadonlySet<string> | null> | undefined;
  let slots: Promise<ReadonlySet<string> | null> | undefined;
  let asking: Promise<ReadonlySet<string> | null> | undefined;
  const failed = (what: string, error: unknown) => {
    bb.log.warn(`Stopped-lead check could not read ${what}: ${errorMessage(error)}`);
    return null;
  };
  const enabled = () => installed ??= bb.sdk.plugins.list({ signal: AbortSignal.timeout(READ_TIMEOUT_MS) })
    .then(({ plugins }) => new Set(plugins.filter((plugin) => plugin.enabled).map((plugin) => plugin.id)))
    .catch((error: unknown) => failed("the plugin list", error));
  /** An absent or disabled plugin means no wait from it; a failed or malformed answer means unknown. */
  const read = async (pluginId: string, ask: () => Promise<Iterable<string>>): Promise<ReadonlySet<string> | null> => {
    const plugins = await enabled();
    if (!plugins) return null;
    if (!plugins.has(pluginId)) return new Set<string>();
    try { return new Set(await ask()); }
    catch (error) { return failed(pluginId, error); }
  };
  return {
    slots: () => slots ??= read("slots", async () => {
      const answer = await bb.sdk.plugins.callRpc({ pluginId: "slots", method: "status", input: {}, outputSchema: slotsStatusSchema, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
      // A queued request of any pool will be granted and wake its session; a held service lease is a server, not a run.
      return answer.data.pools.flatMap((pool) => [
        ...pool.queue.flatMap((entry) => entry.threadId ? [entry.threadId] : []),
        ...(pool.pool === "service" ? [] : pool.leases.flatMap((lease) => [lease.holderThreadId, lease.ownerThreadId].filter((id): id is string => !!id))),
      ]);
    }),
    asking: () => asking ??= read("agent-hub", async () =>
      (await bb.sdk.plugins.callRpc({ pluginId: "agent-hub", method: "recipients", input: {}, outputSchema: hubSchema, signal: AbortSignal.timeout(READ_TIMEOUT_MS) })).asking),
  };
}

const gone = (thread: Pick<ListedThread, "archivedAt" | "deletedAt" | "originKind" | "originPluginId" | "visibility">) =>
  thread.archivedAt != null || thread.deletedAt != null || isSideChatShapedThread(thread);

const resting = (status: string) => status === "idle" || status === "error";
/** Whether the session is running or about to run; undefined when the host did not say. */
export function busy(thread: Pick<ListedThread, "status" | "runtime">): boolean | undefined {
  const display = thread.runtime?.displayStatus;
  if (!thread.status || !display) return undefined;
  return !resting(thread.status) || !resting(display);
}

export type LeadThread = { kind: "gone" } | { kind: "unknown" } | { kind: "live"; item: ListedThread };

/** Every host read is bounded, so a hung one becomes unknown instead of holding what waits for the answer. */
const deadline = () => AbortSignal.timeout(READ_TIMEOUT_MS);

export async function readLead(bb: BbPluginApi, threadId: string): Promise<LeadThread> {
  try {
    const item = (await bb.sdk.threads.list({ threadIds: [threadId], includeHidden: true, limit: 1, signal: deadline() })).find((row) => row.id === threadId);
    if (item) return gone(item) ? { kind: "gone" } : { kind: "live", item };
    // Left out of the list: only the session's own record says whether it is really gone.
    const thread = await bb.sdk.threads.get({ threadId, signal: deadline() });
    return thread.deletedAt != null || thread.archivedAt != null ? { kind: "gone" } : { kind: "unknown" };
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found" ? { kind: "gone" } : { kind: "unknown" };
  }
}

export interface LeadTurns {
  /** The last completed turn that a reminder or a compaction did not make on its own; "none" when there is none. */
  key: string;
  endedAt: number | null;
  /** When the turn that took each reminder batch completed. */
  reminderEnds: ReadonlyMap<string, number>;
}

type Event = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>>[number];
const BATCH_MARKER = /<!-- work-board-attention:(\S+?) -->/g;

/** Undefined while older history is still needed to decide. */
function turnsFrom(events: readonly Event[], complete: boolean, isReminder: (batchId: string) => boolean): LeadTurns | undefined {
  const requests = new Map<string, string[]>();
  for (const event of events) {
    const requestId = (event.data as { requestId?: unknown }).requestId;
    if (event.type === "client/turn/requested" && typeof requestId === "string") requests.set(requestId, deliveredTexts(event.data));
  }
  const completions = events.filter((event) => event.type === "turn/completed");
  const reminderEnds = new Map<string, number>();
  for (const [index, done] of completions.entries()) {
    const floor = completions[index + 1]?.seq;
    if (floor === undefined && !complete) return undefined;
    const within = events.filter((event) => event.seq < done.seq && (floor === undefined || event.seq > floor));
    const inputs: (string[] | undefined)[] = within
      .filter((event) => event.type === "turn/input/accepted")
      .map((event) => requests.get((event.data as { clientRequestId?: string }).clientRequestId ?? ""));
    if (inputs.some((texts) => texts === undefined) && !complete) return undefined;
    const reminders = inputs.map((texts) => (texts ?? []).map((text) => [...text.matchAll(BATCH_MARKER)].map((match) => match[1]!).filter(isReminder)));
    for (const batch of reminders.flat(2)) reminderEnds.set(batch, done.createdAt);
    const reminderOnly = inputs.length > 0 && reminders.every((blocks) => blocks.length > 0 && blocks.every((found) => found.length > 0));
    const compaction = within.some((event) => event.type === "thread/compacted") && inputs.every((texts) => texts?.every((text) => text.trim() === "/compact"));
    if (reminderOnly || compaction) continue;
    const scope = (done as { scope?: { turnId?: string } }).scope;
    return { key: scope?.turnId ?? `seq:${done.seq}`, endedAt: done.createdAt, reminderEnds };
  }
  return complete ? { key: "none", endedAt: null, reminderEnds } : undefined;
}

export async function readTurns(bb: BbPluginApi, threadId: string, isReminder: (batchId: string) => boolean): Promise<LeadTurns | null> {
  const events: Event[] = [];
  try {
    for (let page = 0; page < EVENT_PAGES; page++) {
      const rows = await bb.sdk.threads.events.list({
        threadId, types: ["turn/completed", "client/turn/requested", "turn/input/accepted", "thread/compacted"], order: "desc", limit: String(EVENT_PAGE),
        ...(events.length ? { beforeSeq: String(events.at(-1)!.seq) } : {}), signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      });
      events.push(...rows);
      const found = turnsFrom(events, rows.length < EVENT_PAGE, isReminder);
      if (found) return found;
    }
  } catch (error) {
    bb.log.warn(`Stopped-lead check could not read the turns of ${threadId}: ${errorMessage(error)}`);
  }
  return null;
}

export interface LeadFailure {
  /** The failed turn, or the host error that had none: the same failure keeps it, a failed retry gets another. */
  key: string;
  at: number;
  error: string;
}

const ERROR_LIMIT = 300;

/**
 * What a session in `error` stands on: its newest ended turn or host error, with the error text. Null when it will continue
 * by itself (a retry or another message is queued, a stopped-lead reminder of ours excepted) or when that cannot be read.
 */
export async function readFailure(bb: BbPluginApi, threadId: string): Promise<LeadFailure | null> {
  try {
    const queue = await bb.sdk.threads.queuedMessages.list({ threadId, signal: deadline() });
    if (queue.some((row) => !abandoned(row) && !(row.originPluginId === bb.pluginId && isLeadReminderText(rowText(row))))) return null;
    const events = await bb.sdk.threads.events.list({ threadId, types: ["turn/completed", "system/error", "provider/error"], order: "desc", limit: "20", signal: deadline() });
    const index = Math.max(0, events.findIndex((event) => event.type !== "provider/error"));
    const ended = events[index];
    if (!ended) return null;
    const scope = (ended as { scope?: { turnId?: string } }).scope;
    const previous = events.findIndex((event, at) => at > index && event.type === "turn/completed");
    const data = events.slice(0, previous < 0 ? events.length : previous).find((event) => event.type !== "turn/completed")?.data as { message?: string; detail?: string } | undefined;
    const text = [...new Set([data?.message, data?.detail].filter(Boolean))].join(": ").replaceAll("<!--", "").replace(/\s+/g, " ").trim();
    return { key: scope?.turnId ?? `seq:${ended.seq}`, at: ended.createdAt, error: text.slice(0, ERROR_LIMIT) || "bb recorded no error text" };
  } catch (error) {
    bb.log.warn(`Stopped-lead check could not read the failure of ${threadId}: ${errorMessage(error)}`);
    return null;
  }
}

export interface Waits {
  /**
   * `deferred`: nothing else would wake the lead, but another stopped-lead reminder is queued at it. Nothing is sent
   * meanwhile and no stop ends, so two projects that share a lead cannot keep restarting each other's stops.
   */
  state: "clear" | "waiting" | "unknown" | "deferred";
  reason: string;
  /** Batches of the judged reminders that are still queued at the lead. */
  queuedReminders: ReadonlySet<string>;
}

type QueuedRow = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["queuedMessages"]["list"]>>[number];
/** A queued row the host will never send. */
export const abandoned = (row: QueuedRow) => row.state === "failed_exhausted" || row.waitingOn?.kind === "superseded";
const rowText = (row: QueuedRow) => row.content.map((part) => part.type === "text" ? part.text : "").join("\n");

/** Why a session that is not running would still wake on its own, from its listed facts. */
function ownWait(thread: ListedThread): Pick<Waits, "state" | "reason"> | null {
  if (thread.hasPendingInteraction) return { state: "waiting", reason: `${thread.id} waits for an answer in its session` };
  const activity = thread.activity;
  if (!activity) return { state: "unknown", reason: `${thread.id} has no activity counts` };
  return activity.activeBackgroundAgentCount + activity.activeBackgroundCommandCount + activity.activeWorkflowCount > 0
    ? { state: "waiting", reason: `${thread.id} has background work` }
    : null;
}

/**
 * Everything that would still wake `lead`: its own background work and queue, any live session below it or among its
 * cards' workers (at every depth), their Slots runs and their open owner questions. The lead's own run state is the
 * caller's to judge. `judged` holds the batches of the notices being decided: only those are not a wait of their own.
 */
export async function readWaits(bb: BbPluginApi, plugins: PluginWaits, lead: ListedThread, workers: readonly string[], judged: ReadonlySet<string>): Promise<Waits> {
  const queuedReminders = new Set<string>();
  const answer = (state: Waits["state"], reason: string): Waits => ({ state, reason, queuedReminders });
  let unknown = "";
  const threads = new Map<string, ListedThread>([[lead.id, lead]]);
  const judge = (thread: ListedThread): Waits | null => {
    if (thread.id !== lead.id) {
      const running = busy(thread);
      if (running === undefined) unknown ||= `${thread.id} has no run state`;
      if (running) return answer("waiting", `${thread.id} is working`);
    }
    const own = ownWait(thread);
    if (own?.state === "waiting") return answer("waiting", own.reason);
    if (own) unknown ||= own.reason;
    return null;
  };
  try {
    let wait = judge(lead);
    if (wait) return wait;
    const roots = [...new Set(workers)].filter((id) => id !== lead.id);
    // One budget for every session asked about, gone ones included, spent before the reads about it.
    const asked = new Set<string>([lead.id]);
    const within = (ids: readonly string[]) => {
      for (const id of ids) asked.add(id);
      return asked.size <= WALK_LIMITS.threads;
    };
    if (!within(roots)) return answer("unknown", "too many linked sessions");
    for (let offset = 0; offset < roots.length; offset += WALK_LIMITS.page) {
      const ids = roots.slice(offset, offset + WALK_LIMITS.page);
      const listed = new Map((await bb.sdk.threads.list({ threadIds: ids, includeHidden: true, limit: ids.length, signal: deadline() })).map((thread) => [thread.id, thread]));
      for (const id of ids) {
        let thread = listed.get(id);
        if (!thread) {
          // A worker left out of the answer is not an absent one: only its own record says it is gone.
          const read = await readLead(bb, id);
          if (read.kind === "live") thread = read.item;
          else {
            if (read.kind === "unknown") unknown ||= `${id} was left out of the session list`;
            continue;
          }
        }
        if (gone(thread) || threads.has(thread.id)) continue;
        threads.set(thread.id, thread);
        if ((wait = judge(thread))) return wait;
      }
    }
    let frontier = [...threads.keys()];
    for (let depth = 0; frontier.length; depth++) {
      if (depth >= WALK_LIMITS.depth) return answer("unknown", "too many levels of child sessions");
      const next: string[] = [];
      for (const parentThreadId of frontier) {
        for (let offset = 0; ; offset += WALK_LIMITS.page) {
          const children = await bb.sdk.threads.list({ parentThreadId, includeHidden: true, limit: WALK_LIMITS.page, offset, signal: deadline() });
          for (const child of children) {
            if (!within([child.id])) return answer("unknown", "too many child sessions");
            if (gone(child) || threads.has(child.id)) continue;
            threads.set(child.id, child);
            next.push(child.id);
            if ((wait = judge(child))) return wait;
          }
          if (offset >= WALK_LIMITS.threads) return answer("unknown", "too many child sessions");
          if (children.length < WALK_LIMITS.page) break;
        }
      }
      frontier = next;
    }
    const [slots, asking] = await Promise.all([plugins.slots(), plugins.asking()]);
    if (!slots) unknown ||= "Slots could not be read";
    if (!asking) unknown ||= "Agent Hub could not be read";
    for (const id of threads.keys()) {
      if (slots?.has(id)) return answer("waiting", `${id} has a Slots run`);
      if (asking?.has(id)) return answer("waiting", `${id} asks the owner`);
    }
    let deferred = "";
    for (const id of threads.keys()) {
      for (const row of await bb.sdk.threads.queuedMessages.list({ threadId: id, signal: deadline() })) {
        if (abandoned(row)) continue;
        const text = rowText(row);
        if (row.originPluginId === bb.pluginId && isLeadIdleText(text)) {
          const batch = [...text.matchAll(BATCH_MARKER)].at(-1)?.[1];
          if (batch && judged.has(batch)) {
            if (id === lead.id) queuedReminders.add(batch);
            continue;
          }
          if (id === lead.id && isLeadReminderText(text)) {
            deferred ||= "another stopped-lead reminder is queued";
            continue;
          }
        }
        return answer("waiting", `${id} has a queued message`);
      }
    }
    return unknown ? answer("unknown", unknown) : deferred ? answer("deferred", deferred) : answer("clear", "");
  } catch (error) {
    bb.log.warn(`Stopped-lead check could not read the sessions of ${lead.id}: ${errorMessage(error)}`);
    return answer("unknown", errorMessage(error));
  }
}
