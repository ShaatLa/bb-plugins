import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createActiveCardLedger } from "./active-card-ledger";
import { createMetrics } from "./metrics";
import plugin from "./server";
import { fakeBoard } from "./work-board-fake-bb";

const PROJECT = "proj_sample", OTHER = "proj_other";
const MINUTE = 60_000, DAY = 86_400_000;
const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const cleanups: (() => Promise<unknown>)[] = [];
// Only the clock is controlled: Git, the builder and promises run as usual.
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(T0); });
afterEach(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Held = { resolve: (id?: string) => void; reject: (error: Error) => void; request: { prompt: string; projectId: string } };

async function setup({ enabled = false, ledgerCard = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "spawn-activity-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const cli = join(root, "bin", "bb"), repo = join(root, "repo");
  await mkdir(join(root, "bin"));
  await mkdir(repo);
  const card = { task: { id: "task_a", key: "EXA-1", status: "in_progress", archivedAt: null },
    project: { id: "tracker_example", linkedBbProjectId: PROJECT, statuses: [{ id: "in_progress" }] }, dependencies: { blockedBy: [] } };
  await fakeBoard(cli, join(root, "board"), { show: card });
  vi.stubEnv("BB_CLI", cli);
  // `--two` asks for automatic selection between two providers that are not ready, so the start is refused.
  await writeFile(join(repo, "spawn.py"), `import json, sys
c = json.load(sys.stdin)
s = {"version":1,"brief":"Review the change.","spawn":{"parentThreadId":c["parentThreadId"],"providerId":"codex"}}
if "--two" in sys.argv: s["providerPolicy"] = {"pinned":False,"eligible":[{"providerId":"codex"},{"providerId":"claude-code"}]}
print(json.dumps(s))
`);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-b", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.test");
  git("add", "."); git("commit", "-m", "Add builder");

  const projects = [{ id: PROJECT, name: "Sample" }, { id: OTHER, name: "Other" }];
  let host = createFakePluginHost({ pluginId: "spawn-gate", agentSkillIds: ["spawn-gate"], sdk: {
    projects: { list: async () => projects, get: async () => ({ id: PROJECT, kind: "standard", gitRemoteUrl: repo, sources: [{ hostId: "host_a", isDefault: true, path: repo }] }) },
    threads: { get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: threadId === "thr_elsewhere" ? OTHER : PROJECT, environmentId: "env_a" }),
      events: { list: async () => [] } },
  } });
  const held: Held[] = [];
  const state = { hold: false, started: 0 };
  const stub = () => {
    const { harness } = host;
    harness.sdk.stub("plugins.list", async () => ({ plugins: [] }));
    harness.sdk.stub("threads.spawn", async (request: Held["request"]) => {
      const id = `thr_child${++state.started}`;
      if (!state.hold) return makeThreadResponse({ id });
      return new Promise((resolve, reject) => held.push({ request, reject, resolve: (child = id) => resolve(makeThreadResponse({ id: child })) }));
    });
    harness.sdk.stub("environments.get", async () => ({ id: "env_a", hostId: "host_a" }));
    harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_a" }));
    harness.sdk.stub("system.providerStates", async () => ({ providers: [{ providerId: "codex", status: "ready" }] }));
    harness.sdk.stub("projects.branches", async () => ({ checkout: { kind: "branch", headSha: "abc" } }));
    harness.sdk.stub("providers.models", async () => ({ modelLoadError: null, models: [{ id: "model-a", reasoningDiscovery: "known", supportedReasoningEfforts: [] }] }));
    harness.sdk.stub("plugins.callRpc", async ({ method, input }: { method: string; input: { attemptId: string; taskId: string; bbProjectId: string } }) => {
      if (ledgerCard && method === "config.get") return { projectId: "tracker_example", values: { sessionRoles: [{ key: "executor", label: "Executor" }] } };
      if (ledgerCard && method === "activeCards.reserve.v1") return { taskId: input.taskId, workBoardProjectId: "tracker_example", bbProjectId: input.bbProjectId, status: "off", attemptId: input.attemptId, revision: 0 };
      throw new Error("unavailable");
    });
  };
  stub();
  await plugin(host.bb);
  cleanups.push(() => host.harness.lifecycle.dispose());
  const rpc = (method: string, input: unknown) => host.harness.behavior.callRpc(method, input);
  await rpc("settings.write", { projectId: PROJECT, values: { enabled, method: "script" } });
  const request = { projectId: PROJECT, parentThreadId: "thr_parent", args: ledgerCard ? ["--card=EXA-1", "--role", "executor"] : [] };
  const activity = async (projectId = PROJECT, since = "5m") => {
    const result = await host.harness.behavior.runCli(["activity", "--project", projectId, "--since", since, "--json"]);
    expect(result).toMatchObject({ exitCode: 0 });
    expect(Buffer.byteLength(result.stdout!)).toBeLessThan(1024);
    return JSON.parse(result.stdout!);
  };
  const dispatch = (text: string, thread = "thr_child1") => host.harness.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({
    project: { id: PROJECT }, thread: { id: thread, projectId: PROJECT, status: "pending" }, attempt: "start-turn",
    initiator: "agent", senderThreadId: "thr_parent", parentThreadId: "thr_parent", input: { text },
  }));
  return {
    held, state, request, activity, rpc, dispatch,
    get harness() { return host.harness; },
    db: () => host.bb.storage.database(),
    start: () => rpc("start", request),
    mint: () => rpc("mint", { projectId: PROJECT, parentThreadId: "thr_parent", brief: "Review the change." }) as Promise<{ prompt: string }>,
    called: (count: number) => vi.waitFor(() => expect(held).toHaveLength(count), { timeout: 20_000 }),
    reload: async () => { host = { ...host, ...await host.harness.lifecycle.reload(plugin) }; stub(); },
  };
}
/** Moves past the activation, so that a whole window of history exists. */
const settle = (ms = 10 * MINUTE) => vi.setSystemTime(Date.now() + ms);

it("counts queued starts, keeps a long attempt busy and separates destinations", async () => {
  const f = await setup();
  settle();
  expect(await f.activity()).toEqual({ projectId: PROJECT, observedAt: "2026-01-01T12:10:00.000Z", since: "2026-01-01T12:05:00.000Z",
    queued: 0, active: 0, lastConfirmedStartAt: null, state: "idle", reason: "no_activity" });
  f.state.hold = true;
  const first = f.start();
  await f.called(1);
  const second = f.rpc("start.v2", f.request);
  expect(await f.activity()).toMatchObject({ state: "busy", reason: "queued", queued: 1, active: 1 });
  expect(await f.activity(OTHER)).toMatchObject({ state: "idle", queued: 0, active: 0 });
  settle(6 * MINUTE);
  expect(await f.activity()).toMatchObject({ state: "busy", queued: 1, active: 1 });
  f.held[0]!.resolve();
  await first;
  await f.called(2);
  settle(6 * MINUTE);
  expect(await f.activity()).toMatchObject({ state: "busy", reason: "active", queued: 0, active: 1 });
  f.held[1]!.resolve();
  await second;
  expect(await f.activity()).toMatchObject({ state: "busy", reason: "recent_start", queued: 0, active: 0 });
});

it("counts a tier start in its destination, in parallel with the CLI start", async () => {
  const f = await setup();
  await f.rpc("config.set", { projectId: OTHER, key: "modelTiers.top", value: "codex/model-a" });
  settle();
  f.state.hold = true;
  const cli = f.harness.behavior.runCli(["start", "--project", PROJECT, "--parent-thread", "thr_parent"]);
  await f.called(1);
  const tier = f.rpc("tiers.start.v1", { projectId: PROJECT, tierProjectId: OTHER, tier: "top", title: "Example", brief: "Example task" });
  await f.called(2);
  expect(await f.activity()).toMatchObject({ state: "busy", active: 2, queued: 0 });
  expect(await f.activity(OTHER)).toMatchObject({ state: "idle", active: 0 });
  f.held[1]!.resolve();
  await expect(tier).resolves.toMatchObject({ outcome: "success" });
  f.held[0]!.resolve();
  expect(await cli).toMatchObject({ exitCode: 0 });
  // A successful start with no automatic provider selection.
  expect(await f.activity()).toMatchObject({ state: "busy", reason: "recent_start", active: 0, lastConfirmedStartAt: new Date().toISOString() });
});

it("includes the window start, also across UTC midnight", async () => {
  vi.setSystemTime(Date.parse("2026-01-01T23:40:00.000Z"));
  const f = await setup();
  const confirmed = Date.parse("2026-01-01T23:58:00.000Z");
  vi.setSystemTime(confirmed);
  await f.start();
  vi.setSystemTime(confirmed + 5 * MINUTE);
  expect(await f.activity()).toMatchObject({ state: "busy", reason: "recent_start", since: "2026-01-01T23:58:00.000Z", lastConfirmedStartAt: "2026-01-01T23:58:00.000Z" });
  settle(1);
  expect(await f.activity()).toMatchObject({ state: "idle", reason: "no_activity", lastConfirmedStartAt: "2026-01-01T23:58:00.000Z" });
});

it("reports an incomplete window after a reload and keeps a saved recent start busy", async () => {
  const f = await setup();
  expect(await f.activity()).toMatchObject({ state: "unknown", reason: "history_incomplete" });
  settle();
  await f.start();
  await f.reload();
  expect(await f.activity()).toMatchObject({ state: "busy", reason: "recent_start" });
  settle(5 * MINUTE - 1);
  expect(await f.activity()).toMatchObject({ state: "busy" });
  settle(1);
  expect(await f.activity()).toMatchObject({ state: "busy" });
  settle(1);
  expect(await f.activity()).toMatchObject({ state: "idle" });
});

it.each([false, true])("keeps a spawn held across a reload unknown with the gate enabled=%s", async enabled => {
  const f = await setup({ enabled });
  settle();
  f.state.hold = true;
  const start = f.start().then(() => "started", () => "failed");
  await f.called(1);
  await f.reload();
  settle(); // The admission expired and the window is full.
  expect(await f.activity()).toMatchObject({ state: "unknown", reason: "open_spawn", active: 0, lastConfirmedStartAt: null });
  settle(3 * DAY);
  expect(await f.activity()).toMatchObject({ state: "unknown", reason: "open_spawn" });
  // The disposed activation's database is closed; its late return is still saved.
  f.held[0]!.resolve();
  expect(await start).toBe("started");
  expect(await f.activity()).toMatchObject({ state: "busy", reason: "recent_start", lastConfirmedStartAt: new Date().toISOString() });
  expect(f.db().prepare("SELECT count(*) AS n FROM gate_open_spawns").get()).toEqual({ n: 0 });
  settle();
  expect(await f.activity()).toMatchObject({ state: "idle", reason: "no_activity" });
});

it("confirms a late return in the same activation", async () => {
  const f = await setup();
  settle();
  f.state.hold = true;
  const start = f.start();
  await f.called(1);
  settle(3 * DAY);
  f.held[0]!.resolve();
  await start;
  expect(await f.activity()).toMatchObject({ state: "busy", reason: "recent_start" });
  settle();
  expect(await f.activity()).toMatchObject({ state: "idle" });
});

it.each([false, true])("keeps an ambiguous reply unknown after its admission is gone, gate enabled=%s", async enabled => {
  const f = await setup({ enabled });
  settle();
  f.state.hold = true;
  const start = expect(f.start()).rejects.toThrow("socket closed");
  await f.called(1);
  f.held[0]!.reject(new Error("socket closed"));
  await start;
  expect(f.db().prepare("SELECT count(*) AS n FROM tokens").get()).toEqual({ n: 0 });
  settle(3 * DAY);
  expect(await f.activity()).toMatchObject({ state: "unknown", reason: "open_spawn", lastConfirmedStartAt: null });
  await f.reload();
  settle();
  expect(await f.activity()).toMatchObject({ state: "unknown", reason: "open_spawn" });
});

it("does not take a child written by the dispatch hook as the end of a card spawn", async () => {
  const f = await setup({ enabled: true, ledgerCard: true });
  settle();
  f.state.hold = true;
  const start = f.start().then(() => "started", (error: Error) => error.message);
  await Promise.race([f.called(1), start.then(outcome => { throw new Error(`Start ended early: ${outcome}`); })]);
  expect(await f.dispatch(f.held[0]!.request.prompt)).toMatchObject({ action: "proceed" });
  expect(createActiveCardLedger(f.db()).roleOf(PROJECT, "thr_child1")).toBe("executor");
  expect(f.db().prepare("SELECT count(*) AS n FROM tokens").get()).toEqual({ n: 0 });
  await f.reload();
  settle();
  expect(await f.activity()).toMatchObject({ state: "unknown", reason: "open_spawn", lastConfirmedStartAt: null });
  // A throw after the reload proves nothing either.
  f.held[0]!.reject(new Error("socket closed"));
  await start;
  expect(await f.activity()).toMatchObject({ state: "unknown", reason: "open_spawn", lastConfirmedStartAt: null });
});

it("never confirms a mint, an external spawn, a dispatch, a selection, a dry run or a refusal", async () => {
  const f = await setup({ enabled: true });
  settle();
  const quiet = { state: "idle", lastConfirmedStartAt: null };
  await f.rpc("start", { ...f.request, dryRun: true });
  await expect(f.rpc("start", { ...f.request, args: ["--two"] })).rejects.toThrow("No eligible provider");
  await expect(f.rpc("start", { ...f.request, parentThreadId: "thr_elsewhere" })).rejects.toThrow("Use a parent thread");
  expect(f.db().prepare("SELECT count(*) AS n FROM gate_selection_events").get()).toEqual({ n: 1 });
  expect(await f.activity()).toMatchObject(quiet);
  const { prompt } = await f.mint();
  settle(6 * MINUTE);
  expect(await f.activity()).toMatchObject({ state: "unknown", reason: "unused_admission", lastConfirmedStartAt: null });
  // The external spawn reaches the gate; the host can still refuse it after this proceed.
  expect(await f.dispatch(prompt, "thr_external")).toMatchObject({ action: "proceed" });
  expect(await f.activity()).toMatchObject({ state: "unknown", reason: "external_dispatch", lastConfirmedStartAt: null });
  settle();
  expect(await f.activity()).toMatchObject(quiet);
  // A rejected dispatch records nothing.
  expect(await f.dispatch("Review the change.", "thr_refused")).toMatchObject({ action: "reject" });
  expect(await f.activity()).toMatchObject(quiet);
});

it("sees a first dispatch with the gate off", async () => {
  const f = await setup();
  settle();
  expect(await f.dispatch("Review the change.", "thr_external")).toMatchObject({ action: "proceed" });
  expect(await f.activity()).toMatchObject({ state: "unknown", reason: "external_dispatch" });
});

it("never reads idle when activity cannot be saved or read, and leaves launches unchanged", async () => {
  const f = await setup();
  settle();
  const fail = (table: string) => f.db().exec(`CREATE TRIGGER fail_${table} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'full'); END`);
  fail("gate_activity");
  expect(await f.dispatch("Review the change.", "thr_external")).toMatchObject({ action: "proceed" });
  expect(await f.activity()).toMatchObject({ state: "unknown", reason: "observation_failed" });
  await expect(f.start()).resolves.toMatchObject({ dryRun: false });
  settle();
  // The row of the start stays, because its confirmation was lost.
  expect(await f.activity()).toMatchObject({ state: "unknown", reason: "open_spawn" });
  f.db().exec("DELETE FROM gate_open_spawns");
  fail("gate_open_spawns");
  f.state.hold = true;
  const start = expect(f.start()).rejects.toThrow("socket closed");
  await f.called(1);
  f.held[0]!.reject(new Error("socket closed"));
  await start;
  settle();
  expect(await f.activity()).toMatchObject({ state: "unknown", reason: "open_spawn" });
  f.db().exec("DROP TABLE gate_activity");
  expect(await f.activity(OTHER)).toMatchObject({ state: "unknown", reason: "observation_failed" });
});

const openSince = (f: Awaited<ReturnType<typeof setup>>) =>
  new Date((f.db().prepare("SELECT min(at) AS at FROM gate_open_spawns").get() as { at: number }).at).toISOString();
const clear = async (f: Awaited<ReturnType<typeof setup>>, projectId = PROJECT) => {
  const result = await f.harness.behavior.runCli(["activity", "clear", "--project", projectId], { threadId: "thr_operator" });
  expect(result).toMatchObject({ exitCode: 0 });
  return JSON.parse(result.stdout!);
};

it("clears a thrown spawn of one project, after which a quiet window reads idle", async () => {
  const f = await setup();
  await f.rpc("config.set", { projectId: OTHER, key: "modelTiers.top", value: "codex/model-a" });
  settle();
  f.state.hold = true;
  const cli = expect(f.start()).rejects.toThrow("socket closed");
  await f.called(1);
  const thrownAt = openSince(f);
  f.held[0]!.reject(new Error("socket closed"));
  await cli;
  const tier = f.rpc("tiers.start.v1", { projectId: OTHER, tierProjectId: OTHER, tier: "top", title: "Example", brief: "Example task" });
  const elsewhere = expect(tier).rejects.toThrow("socket closed");
  await f.called(2);
  f.held[1]!.reject(new Error("socket closed"));
  await elsewhere;
  settle();
  expect(await f.activity(OTHER)).toMatchObject({ state: "unknown", reason: "open_spawn" });
  expect(await f.activity()).toMatchObject({ state: "unknown", reason: "open_spawn", oldestOpenSpawnAt: thrownAt });

  expect(await clear(f)).toEqual({ projectId: PROJECT, cleared: 1, spawnedAt: [thrownAt] });
  expect(f.harness.logEntries.filter(entry => entry.message.includes("open spawn"))).toMatchObject([
    { level: "info", message: `Project ${PROJECT}: 1 open spawn(s) cleared by thr_operator` }]);
  const quiet = await f.activity();
  expect(quiet).toMatchObject({ state: "idle", reason: "no_activity" });
  expect(quiet).not.toHaveProperty("oldestOpenSpawnAt");
  expect(await f.activity(OTHER)).toMatchObject({ state: "unknown", reason: "open_spawn" });
  expect(await clear(f)).toEqual({ projectId: PROJECT, cleared: 0, spawnedAt: [] });
});

it("keeps a running spawn and clears one cut off by a reload", async () => {
  const f = await setup();
  settle();
  f.state.hold = true;
  const cutOff = f.start().then(() => "started", () => "failed");
  await f.called(1);
  const cutOffAt = openSince(f);
  await f.reload();
  settle();
  const running = f.start();
  await f.called(2);
  expect(await clear(f)).toEqual({ projectId: PROJECT, cleared: 1, spawnedAt: [cutOffAt] });
  expect(f.db().prepare("SELECT count(*) AS n FROM gate_open_spawns").get()).toEqual({ n: 1 });
  expect(await f.activity()).toMatchObject({ state: "busy", reason: "active" });
  f.held[1]!.resolve();
  await running;
  // A cleared spawn that returns after all is still confirmed.
  settle();
  f.held[0]!.resolve();
  expect(await cutOff).toBe("started");
  expect(await f.activity()).toMatchObject({ state: "busy", reason: "recent_start" });
});

it("refuses to clear an unknown project", async () => {
  const f = await setup();
  expect(await f.harness.behavior.runCli(["activity", "clear", "--project", "proj_missing"]))
    .toMatchObject({ exitCode: 1, stderr: expect.stringContaining("Unknown project") });
  expect(await f.harness.behavior.runCli(["activity", "clear", "--help"])).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("Check before clearing") });
});

it("refuses an unknown project and a bad window", async () => {
  const f = await setup();
  for (const [args, message] of [
    [["--project", "proj_missing"], "Unknown project"],
    [["--project", PROJECT, "--since", "0m"], "Set --since"],
    [["--project", PROJECT, "--since", "5"], "Set --since"],
  ] as const) {
    expect(await f.harness.behavior.runCli(["activity", ...args])).toMatchObject({ exitCode: 1, stderr: expect.stringContaining(message) });
  }
  expect(await f.harness.behavior.runCli(["activity", "--help"])).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("history_incomplete") });
});

it("reads only its own indexed rows, in one small answer, however long the history is", async () => {
  const executed: string[] = [];
  // Records every statement that the plugin runs, from the first one it prepares.
  const Database = (await import("better-sqlite3")).default;
  const prepare = Database.prototype.prepare;
  const spy = vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: InstanceType<typeof Database>, sql: string) {
    const statement = prepare.call(this, sql) as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const method of ["get", "all", "run", "iterate"]) {
      const original = statement[method]!.bind(statement);
      statement[method] = (...args) => { executed.push(sql); return original(...args); };
    }
    return statement as never;
  });
  cleanups.push(async () => spy.mockRestore());
  const f = await setup({ enabled: true });
  const db = f.db();
  const metrics = await createMetrics({ ...f.harness, rpc: { experimental_invalidate() {} }, sdk: { projects: { list: async () => [{ id: PROJECT, name: "Sample" }] } },
    storage: { kv: { get: async () => new Date(T0).toISOString(), set: async () => {} } }, log: { warn() {} } } as never, db);
  const candidate = (providerId: string) => ({ providerId, modelId: "example-model-name", hostId: "host_example12345", device: null, localReady: false,
    score: 1.25, scoreState: "known" as const, observedAt: T0 });
  // The volume of the control day in the card: 158 successful starts and 193 selection events.
  const fill = () => {
    for (let i = 0; i < 158; i++) metrics.record(PROJECT, "start", "success", { parentThreadId: "thr_parent", card: "EXA-1", sourceCommit: "a".repeat(40) });
    for (let i = 0; i < 193; i++) metrics.recordSelection({ projectId: PROJECT, parentThreadId: "thr_parent", card: "EXA-1", sourceCommit: "a".repeat(40),
      attemptId: null, operation: "start", evidenceAt: T0, candidates: [candidate("codex"), candidate("claude-code"), candidate("antigravity")],
      state: "selected", reasonCode: "provider_order", selected: { providerId: "codex", modelId: "example-model-name", hostId: "host_example12345", device: null, reasoningLevel: "high" } });
    const other = db.prepare("INSERT INTO tokens VALUES (?, ?, ?, ?, ?)");
    const count = (db.prepare("SELECT count(*) AS n FROM tokens").get() as { n: number }).n;
    for (let i = 0; i < 200; i++) other.run(`digest-${count + i}`, OTHER, "thr_parent", "brief", Date.now() + DAY);
  };
  const measure = async () => {
    executed.length = 0;
    const answer = await f.harness.behavior.runCli(["activity", "--project", PROJECT, "--json"]);
    const statements = [...executed];
    const report = await f.harness.behavior.runCli(["report", "--project", PROJECT, "--events"]);
    return { statements, activity: Buffer.byteLength(answer.stdout!), report: Buffer.byteLength(report.stdout!) };
  };
  settle();
  fill();
  const once = await measure();
  for (let i = 0; i < 9; i++) fill();
  const tenfold = await measure();
  expect(tenfold.statements).toEqual(once.statements);
  expect(once.statements).toHaveLength(3);
  for (const sql of once.statements) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(sql.includes("expires") ? [PROJECT, 0] : [PROJECT])) as { detail: string }[];
    expect(plan.map(step => step.detail)).toEqual([expect.stringMatching(/^SEARCH (gate_activity|gate_open_spawns|tokens) USING .*(INDEX|PRIMARY KEY).*project=\?/)]);
  }
  expect(once.activity).toBeLessThan(1024);
  expect(once.report).toBeGreaterThan(100_000);
  console.log(`bytes: report --events ${once.report} (${tenfold.report} with 10x history); activity ${once.activity} (${tenfold.activity})`);
});
