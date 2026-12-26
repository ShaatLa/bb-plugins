import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { registerActiveCardGate } from "../active-limit/gate-rpc";
import { BB_PROJECT, MANAGER } from "../attention/fixtures";
import { registerDelegation } from "../delegate";
import { fixture as baseFixture, rpcError } from "../schedule/fixture";
import { receiptPolling } from "../steer";
import { dispatchProject, sweepAutoDispatch } from "./auto-dispatch";
import { setAutoDispatch } from "./auto-settings";
import { bbCli, resetCapacityCache } from "./capacity";
import { sweepQueueStarts } from "./executor-start";
import { resetUnknownWindows, sweepStartQueues } from "./start-queue";
import { sweepScheduledStarts } from "../schedule/service";

export { BB_PROJECT, MANAGER };
export const GATE = { kind: "plugin" as const, pluginId: "spawn-gate" };
export const LEAD_A = "thr_lead_a", LEAD_B = "thr_lead_b";

type Host = { project?: string; parent?: string | null; archived?: boolean; deleted?: boolean; status?: string; missing?: boolean; fail?: boolean };

/** What the bb CLI answers for the host's room: a project's machine with `limit` slots and `total` running. */
export const cli = { project: "ok" as "ok" | "fail", limit: 8 as number | null, total: 1 as number };
const realRun = bbCli.run;
export function resetAuto() {
  receiptPolling.tries = 1; receiptPolling.delayMs = 0;
  Object.assign(cli, { project: "ok", limit: 8, total: 1 });
  resetCapacityCache(); resetUnknownWindows();
  bbCli.run = async (args) => {
    if (args[0] === "project") { if (cli.project === "fail") throw new Error("bb project show exited 1"); return JSON.stringify({ sources: [{ isDefault: true, hostId: "host_a" }] }); }
    if (args[0] === "concurrency-limit") return JSON.stringify({ hosts: [{ id: "host_a", name: "Example Mac", effectiveLimit: cli.limit }] });
    if (args[0] === "thread") return JSON.stringify({ total: args[3] === "active" ? cli.total : 0, groups: [] });
    throw new Error(`unexpected bb ${args.join(" ")}`);
  };
}
export const restoreAuto = () => { bbCli.run = realRun; };

/** A tracker with the queue's peers registered: Work Board's own delegation and Spawn Gate's active-card methods, and a host that knows the threads the test declares. */
export function autoFixture() {
  const f = baseFixture();
  registerDelegation(f.bb, f.store);
  registerActiveCardGate(f.bb, f.store);
  const hosts = new Map<string, Host>([[MANAGER, { parent: null }], [LEAD_A, { parent: null }], [LEAD_B, { parent: null }], ["thr_setter", { parent: null }]]);
  const reads: string[] = [];
  /** Called as each thread read begins, so a test can change the host or the card between two of Work Board's own reads. */
  const hooks: { onRead?: (threadId: string) => void } = {};
  const statusOf = (host: Host | undefined) => {
    const status = host?.status ?? "idle";
    return { status: status as never, ...(status === "active" ? { runtime: { displayStatus: "active" } } : {}) };
  };
  /** Holds one read of a thread (after `skip` earlier reads of it) until released, so a test can change the queue during a start's own await. */
  const holdRead = { threadId: "", skip: 0, taken: false, release: () => undefined as void, promise: undefined as Promise<void> | undefined };
  const holdNextRead = (threadId: string, skip = 0) => {
    holdRead.threadId = threadId; holdRead.skip = skip; holdRead.taken = false;
    holdRead.promise = new Promise<void>((resolve) => { holdRead.release = resolve; });
    return { release: holdRead.release, reached: () => holdRead.taken };
  };
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    reads.push(threadId);
    hooks.onRead?.(threadId);
    // The answer is the host's state when the read began: a read held up and overtaken by a later change still returns the older snapshot.
    const host = hosts.get(threadId);
    if (holdRead.promise && threadId === holdRead.threadId) {
      if (holdRead.skip > 0) holdRead.skip--;
      else { holdRead.taken = true; const wait = holdRead.promise; holdRead.promise = undefined; await wait; }
    }
    if (host?.fail) throw new Error("host unavailable");
    if (!host || host.missing) throw rpcError("thread_not_found", "no such thread");
    return makeThreadResponse({ id: threadId, projectId: host.project ?? BB_PROJECT, parentThreadId: host.parent === undefined ? MANAGER : host.parent, ...statusOf(host), ...(host.archived ? { archivedAt: 1 } : {}), ...(host.deleted ? { deletedAt: 1 } : {}) } as never);
  });
  f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map((id) => ({ ...makeThreadResponse({ id, parentThreadId: hosts.get(id)?.parent, ...statusOf(hosts.get(id)) } as never), activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 } })) as never);
  f.harness.sdk.stub("threads.update", async ({ threadId, parentThreadId }: { threadId: string; parentThreadId?: string | null }) => {
    hosts.set(threadId, { ...hosts.get(threadId), parent: parentThreadId });
    return makeThreadResponse({ id: threadId, parentThreadId } as never);
  });
  /** Called as Spawn Gate unless another caller is given. */
  const gateCall = (method: string, input: unknown) => f.call(method, input, GATE);
  const reserve = (taskId: string, extra: Record<string, unknown> = {}) => gateCall("activeCards.reserve.v1", { attemptId: `att_${taskId}`, taskId, bbProjectId: BB_PROJECT, parentThreadId: MANAGER, role: "executor", ...extra });
  const limit = (value: number | null) => {
    f.db.prepare("INSERT INTO project_active_card_limits(project_id,card_limit,revision,updated_at) VALUES (?,?,1,?) ON CONFLICT(project_id) DO UPDATE SET card_limit=excluded.card_limit, revision=revision+1").run(f.tracker.id, value, new Date().toISOString());
  };
  const auto = (on = true) => setAutoDispatch(f.db, f.tracker.id, on);
  const addLead = (task: { id: string }, thread: string, extra: { position?: number } = {}) => f.call("queueAdd", { taskId: task.id, threadId: thread, actor: "owner", ...(extra.position ? { position: extra.position } : {}) });
  const addLeadless = (task: { id: string }, extra: { position?: number } = {}) => f.call("queueAdd", { taskId: task.id, start: true, actor: MANAGER, ...(extra.position ? { position: extra.position } : {}) });
  const dispatch = () => dispatchProject(f.bb, f.store, f.tracker.id);
  /** The plugin's own periodic passes in their production order: scheduled starts (recovery), the queue heads, the sends to leads, then the dispatcher. */
  const sweep = async () => { await sweepScheduledStarts(f.bb, f.store); await sweepStartQueues(f.bb, () => undefined, Date.now, f.store); await sweepQueueStarts(f.bb, f.store); await sweepAutoDispatch(f.bb, f.store); };
  const sentTo = (thread: string) => f.threads.requests.filter((request) => request.threadId === thread).length + f.threads.rows.filter((row) => row.threadId === thread).length;
  const sendBodies = (thread: string) => [...f.threads.rows.filter((row) => row.threadId === thread).map((row) => f.threads.text(row)), ...f.threads.requests.filter((request) => request.threadId === thread).map((request) => request.text)];
  const status = (task: { id: string }) => f.store.tasks.getTask(task.id)!.status;
  const launches = () => f.world.starts.filter((start) => !start.dryRun);
  const queued = () => f.db.prepare<[string], { task_id: string; thread_id: string }>("SELECT task_id, thread_id FROM task_queue WHERE project_id=? ORDER BY position").all(f.tracker.id);
  const starts = () => f.db.prepare<[], { state: string; thread_id: string; hold: string | null; origin: string | null; task_id: string }>("SELECT state, thread_id, hold, origin, task_id FROM queue_starts ORDER BY created_at, rowid").all();
  /** An existing lead's active card: a link to the lead as its current lead on a card past Backlog. */
  const active = (title: string, thread: string, state = "in_progress") => {
    const task = f.card(title, state as never);
    f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: thread, presetName: "Existing thread", title: `${title} session`, liveStatus: "idle", linkOrigin: "manual" });
    f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=? AND thread_id=?").run(task.id, thread);
    return task;
  };
  return { ...f, hosts, reads, hooks, holdNextRead, gateCall, reserve, limit, auto, addLead, addLeadless, dispatch, sweep, sentTo, sendBodies, status, launches, queued, starts, active };
}
export type AutoFixture = ReturnType<typeof autoFixture>;
