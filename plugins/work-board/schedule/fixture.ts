import { vi } from "vitest";
import { setup } from "../attention/fixtures";
import { registerTasksCli } from "../cli";
import { recoverScheduledStarts, sweepScheduledStarts } from "./service";
import { claimManualStart, currentStart, getStart, type Launch } from "./store";

export const MINUTE = 60_000;
export const fixtures: { dispose: () => unknown }[] = [];

type StartInput = { projectId: string; parentThreadId: string; args: string[]; dryRun: boolean; workBoardLaunchId?: string };
export const rpcError = (code: string, message: string) => Object.assign(new Error(message), { code });

export function fixture() {
  const f = setup();
  fixtures.push(f);
  f.threads.sendMode = "inline";
  const { db, bb, store, threads } = f;
  const world = {
    installed: true, method: "script", enabled: true,
    listFail: false, configFail: false,
    starts: [] as StartInput[],
    /** Spawn Gate's `activeCards.capabilities.v1`: absent (a build without it), present, or failing. */
    capability: "absent" as "absent" | "present" | "fail",
    /** `start.v2` answers (when set) instead of wrapping `start`'s. */
    startV2: undefined as ((input: StartInput) => Promise<unknown>) | undefined,
    reconciles: [] as { attemptId: string; reservationId: string }[],
    /** Spawn Gate's `activeCards.reconcile.v1` answer; throws to simulate a failure. */
    reconcile: undefined as ((input: { attemptId: string; reservationId: string }) => Promise<unknown>) | undefined,
    /** Tokenomos `limits.forecast.v1`: not installed while undefined; an Error is thrown. */
    forecast: undefined as unknown,
    /** The Slots `status` answer: not installed while undefined; an Error is thrown. */
    slots: undefined as unknown,
    slotsEnabled: true,
    /** Replaces Spawn Gate's start answer; throws to simulate a failure. */
    start: undefined as ((input: StartInput) => Promise<unknown>) | undefined,
    spawned: [] as ({ prompt: string; parentThreadId?: string } & Record<string, unknown>)[],
    /** The model catalog `providers.models` answers with; `fail` throws instead. */
    catalog: {
      fail: undefined as Error | undefined, calls: [] as Record<string, unknown>[],
      onCall: undefined as (() => void) | undefined,
      available: true, modelLoadError: null as { code: string; detail: string | null; providerId: string } | null, ceiling: "full" as "accept-edits" | "auto" | "full",
      permissionModes: ["accept-edits", "auto", "full"], reasoningDiscovery: "known" as "known" | "unknown",
    },
    spawnFail: undefined as Error | undefined,
    /** The spawn happens, then its response is lost: the caller sees an error. */
    spawnLoseResponse: false,
    children: [] as { id: string; parentThreadId: string; createdAt: number }[],
  };
  f.harness.sdk.stub("plugins.list", async () => {
    if (world.listFail) throw new Error("plugin list unavailable");
    return { plugins: [...(world.installed ? [{ id: "spawn-gate", enabled: true }] : []), ...(world.slots === undefined ? [] : [{ id: "slots", enabled: world.slotsEnabled }])] };
  });
  f.harness.sdk.stub("plugins.callRpc", async (args: { pluginId: string; method: string; input: never; outputSchema: { parse: (value: unknown) => unknown } }) => {
    if (args.pluginId === "tokenomos" && args.method === "limits.forecast.v1") {
      if (world.forecast === undefined) throw rpcError("plugin_not_found", "no such plugin");
      if (world.forecast instanceof Error) throw world.forecast;
      return args.outputSchema.parse(world.forecast);
    }
    if (args.pluginId === "slots" && args.method === "status") {
      if (world.slots instanceof Error) throw world.slots;
      return args.outputSchema.parse(world.slots);
    }
    if (args.pluginId !== "spawn-gate") throw new Error(`unexpected plugin ${args.pluginId}`);
    if (args.method === "config.get") {
      if (world.configFail) throw rpcError("handler_error", "config unavailable");
      return args.outputSchema.parse({ enabled: world.enabled, method: world.method });
    }
    if (args.method === "activeCards.capabilities.v1") {
      if (world.capability === "absent") throw rpcError("unknown_method", "unknown method");
      if (world.capability === "fail") throw rpcError("transport_error", "socket closed");
      return args.outputSchema.parse({ protocol: 1, cardStarts: "required" });
    }
    if (args.method === "activeCards.reconcile.v1") {
      world.reconciles.push(args.input as never);
      return args.outputSchema.parse(await world.reconcile!(args.input as never));
    }
    const input = args.input as StartInput;
    world.starts.push(input);
    if (args.method === "start.v2") {
      if (world.startV2) return args.outputSchema.parse(await world.startV2(input));
      const result = world.start ? await world.start(input) : { dryRun: false, threadId: "thr_launched" };
      return args.outputSchema.parse({ outcome: "success", result });
    }
    if (world.start) return args.outputSchema.parse(await world.start(input));
    return args.outputSchema.parse(input.dryRun ? { dryRun: true } : { dryRun: false, threadId: "thr_launched" });
  });
  f.harness.sdk.stub("providers.models", async (args: Record<string, unknown>) => {
    world.catalog.calls.push(args);
    world.catalog.onCall?.();
    if (world.catalog.fail) throw world.catalog.fail;
    const { available, modelLoadError, ceiling, permissionModes, reasoningDiscovery } = world.catalog;
    return {
      modelLoadError, permissionCeiling: ceiling, selectedOnlyModels: [],
      providers: [{ id: "codex", available, capabilities: { permissionModes } }],
      models: [{ model: "gpt-5", reasoningDiscovery, supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }], supportedServiceTiers: [{ id: "fast" }] }],
    };
  });
  f.harness.sdk.stub("threads.spawn", async (args: { prompt: string; parentThreadId?: string }) => {
    if (world.spawnFail) throw world.spawnFail;
    world.spawned.push({ ...args, prompt: args.prompt });
    if (world.spawnLoseResponse) throw new Error("socket closed");
    return { id: `thr_spawned_${world.spawned.length}` };
  });
  f.harness.sdk.stub("threads.list", async (args: { parentThreadId?: string }) => world.children.filter((child) => child.parentThreadId === args.parentThreadId).map((child) => ({ id: child.id, createdAt: child.createdAt, parentThreadId: child.parentThreadId })));
  f.harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_example" }));

  registerTasksCli(bb, store, { name: "Work Board", version: "test" });
  const task = f.card("Example", "todo");
  const preset = store.tasks.createPreset({ name: "Night worker", providerId: "claude-code", modelId: "claude-sonnet-5", reasoningLevel: "high", serviceTier: null, permissionMode: "full", environmentKind: "project-default", baseBranch: null, machineId: null, instructions: "", builtin: false });
  const gate = { kind: "gate" as const, args: ["--card", "{key}", "--role", "impl"] };
  const viaAgent = { kind: "agent" as const, providerId: "codex", model: "gpt-5", reasoningLevel: "high" };
  const startNow = (launch: Record<string, unknown> = gate, actor = "thr_setter", taskId = task.id) => f.call("startNow", { taskId, launch, actor });
  /** A start whose outcome a restart lost: claimed, never launched, then recovered as `unknown`. */
  const unknownStart = ({ taskId = task.id, actor = "thr_setter", launch = { mode: "spawn_gate", args: ["--card", task.key] } as Launch } = {}) => {
    const claimed = claimManualStart(db, { taskId, launch, setter: actor, parentThreadId: actor });
    recoverScheduledStarts(db);
    return getStart(db, claimed.id)!;
  };
  /** A row an earlier version left waiting for its time: nothing creates one any more. */
  const pendingSchedule = (taskId = task.id, id = `pending_${taskId}`) => {
    const at = new Date().toISOString();
    db.prepare("INSERT INTO scheduled_starts(id,task_id,project_id,start_at,mode,builder_args,setter,state,parent_thread_id,created_at,updated_at) VALUES (?,?,?,'2030-01-01T00:00:00.000Z','spawn_gate','[]','thr_setter','scheduled','thr_setter',?,?)")
      .run(id, taskId, f.tracker.id, at, at);
    return id;
  };
  /** The card's current start as `getScheduledStart` answers it (state, thread, parent, error, reason, manual; null once canceled or when there is none). */
  const info = async (taskId = task.id) => (await f.call("getScheduledStart", { taskId })).scheduledStart;
  /** The store's own read of the card's current start (the record `getScheduledStart` is built from): it also has the canceled state, the launch id, the attempt time and the attached flag, which the public answer leaves out. */
  const start = (taskId = task.id) => currentStart(db, taskId);
  /** The card's system comments whose body matches a SQL-LIKE style pattern (`%` wildcards, case-insensitive), read through the store. */
  const comments = (pattern = "%tart%", taskId = task.id) => {
    const parts = pattern.toLowerCase().split("%");
    const matches = (body: string) => { let at = 0; const text = body.toLowerCase(); for (const [index, part] of parts.entries()) { const found = text.indexOf(part, at); if (found < 0 || (index === 0 && !pattern.startsWith("%") && found !== 0)) return false; at = found + part.length; } return pattern.endsWith("%") || text.endsWith(parts.at(-1)!); };
    return store.tasks.listComments(taskId).filter((comment) => comment.kind === "system" && matches(comment.body)).map((comment) => comment.body);
  };
  /** The start notices a thread received. */
  const to = (threadId: string) => threads.requests.filter((request) => request.threadId === threadId && request.text.includes("The start of")).map((request) => request.text);
  const sweep = () => sweepScheduledStarts(bb, store);
  /** Runs `bb work-board <args>` as thread `thr_setter` unless `env` says otherwise. */
  const run = (args: string[], env: Record<string, string> = {}) => { Object.assign(process.env, { BB_THREAD_ID: "thr_setter", ...env }); return f.harness.runCli(args); };
  return { ...f, run, task, preset, gate, viaAgent, world, startNow, unknownStart, pendingSchedule, info, start, comments, to, sweep };
}
