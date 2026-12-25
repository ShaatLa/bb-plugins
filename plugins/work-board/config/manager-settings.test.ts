import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createStore } from "../api";
import { listAudit } from "../active-limit/store";
import plugin from "../server";
import { DEFAULT_TASK_STATUSES } from "../shared/statuses";
import { getWorkflowPolicy } from "../shared/workflow-policy";

const MANAGER = "thr_manager";
const OTHER_MANAGER = "thr_other_manager";
const AGENT = "thr_agent";
const BB_PROJECT = "proj_example";
const PLUGIN_CALLER = { experimental_caller: { kind: "plugin" as const, pluginId: "example" } };
const CLOSED = /by the project manager or the owner/;

const disposals: (() => Promise<void>)[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(disposals.splice(0).map((dispose) => dispose())); });

async function fixture() {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", agentSkillIds: ["work-board"] });
  const threads = new Map<string, Record<string, unknown>>();
  const gates = new Map<string, Promise<void>>();
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    await gates.get(threadId);
    return makeThreadResponse({ id: threadId, projectId: BB_PROJECT, status: "idle", ...threads.get(threadId) } as never);
  });
  harness.sdk.stub("threads.list", async () => []);
  harness.sdk.stub("threads.queuedMessages.list", async () => []);
  harness.sdk.stub("threads.send", async () => undefined);
  await plugin(bb);
  disposals.push(() => harness.dispose());
  const db = bb.storage.database();
  const { tasks } = createStore(bb);
  const rpc = (method: string, input: unknown, context?: unknown) => harness.callRpc(method, input, context as never) as Promise<any>;
  const cli = (argv: string[], threadId?: string) => harness.runCli(argv, threadId ? { threadId } : undefined);
  const project = async (name: string, prefix: string, manager: string) => {
    const created = await cli(["project", "create", "--name", name, "--prefix", prefix]);
    expect(created.exitCode, created.stderr).toBe(0);
    const id = tasks.listProjects().find((entry) => entry.prefix === prefix)!.id;
    await rpc("updateAttentionManager", { projectId: id, manager });
    return id;
  };
  const id = await project("Example", "EXA", MANAGER);
  const otherId = await project("Other", "OTH", OTHER_MANAGER);
  const tool = async (input: Record<string, unknown>, threadId: string | undefined = MANAGER) => {
    const registered = harness.registrations.agentTools.find((entry) => entry.name === "work_board_authorize_project_setting")!;
    const result = await registered.execute({ project: "EXA", ...input } as never, { threadId, projectId: BB_PROJECT, signal: new AbortController().signal } as never);
    return { result, text: typeof result === "string" ? result : JSON.stringify(result), ref: /wbsr_[\w-]+/.exec(typeof result === "string" ? result : "")?.[0] };
  };
  const grant = async (key: string, value: unknown, expected?: number) => {
    const { ref, text } = await tool({ key, value, ...(expected === undefined ? {} : { expected }) });
    expect(ref, text).toBeTruthy();
    return ref!;
  };
  const get = async (key: string, projectId = id) => (await rpc("config.get", { projectId, key })).values[key];
  const set = (key: string, value: unknown, authorization?: string, extra: Record<string, unknown> = {}, context?: unknown) =>
    rpc("config.set", { projectId: id, key, value, ...(authorization ? { authorization } : {}), ...extra }, context);
  const grants = () => (db.prepare("SELECT count(*) AS n FROM session_role_grants").get() as { n: number }).n;
  return { bb, harness, db, tasks, threads, gates, rpc, cli, id, otherId, tool, grant, get, set, grants };
}
type F = Awaited<ReturnType<typeof fixture>>;

/** One row per closed setting or closed direction: the value written, another valid value, and what the card starts from. */
const ROWS: { name: string; key: string; value: unknown; other: unknown; after?: unknown; before?: (f: F) => Promise<unknown> }[] = [
  { name: "activeCardLimit", key: "activeCardLimit", value: 3, other: 4 },
  { name: "planning", key: "planning", value: "required", other: "optional" },
  { name: "maxPlanIterations", key: "maxPlanIterations", value: 7, other: 8 },
  { name: "planExemptionPolicy", key: "planExemptionPolicy", value: "manager", other: "lead_or_manager" },
  { name: "planFreeze off", key: "planFreeze", value: "off", other: "on", before: (f) => f.rpc("updateProject", { projectId: f.id, planFreeze: "on" }) },
  { name: "strictPlanning off", key: "strictPlanning", value: "off", other: "on", before: (f) => f.rpc("updateProject", { projectId: f.id, strictPlanning: "on" }) },
  { name: "autoPause on", key: "autoPause", value: "on", other: "off" },
  { name: "queueMode", key: "queueMode", value: "off", other: "on" },
  { name: "attentionMode", key: "attentionMode", value: "live", other: "off", before: async (f) => { f.db.prepare("UPDATE projects SET linked_bb_project_id=? WHERE id=?").run(BB_PROJECT, f.id); } },
  { name: "manager", key: "manager", value: "thr_next", other: "thr_else" },
  { name: "sessionRoleInstructions", key: "sessionRoleInstructions", value: "Keep the report short", other: "Something else" },
  { name: "oracleMode", key: "oracleMode", value: "autonomous", other: "test" },
  { name: "oracleThread", key: "oracleThread", value: "thr_oracle", other: null },
  { name: "oracleSessionType", key: "oracleSessionType", value: "card", other: "permanent" },
  { name: "oracleCardProject", key: "oracleCardProject", value: "proj_oracle", other: null },
  { name: "oracleTier", key: "oracleTier", value: "fast", other: "top" },
  { name: "oracleReasoning", key: "oracleReasoning", value: "xhigh", other: "high" },
  { name: "uiOracleEnabled", key: "uiOracleEnabled", value: "on", other: "off" },
  { name: "uiOracleMode", key: "uiOracleMode", value: "autonomous", other: "test" },
  { name: "uiOracleThread", key: "uiOracleThread", value: "thr_ui_oracle", other: null },
  { name: "uiOracleSessionType", key: "uiOracleSessionType", value: "card", other: "permanent" },
  { name: "uiOracleCardProject", key: "uiOracleCardProject", value: "proj_oracle", other: null },
  { name: "uiOracleTier", key: "uiOracleTier", value: "fast", other: "top" },
  { name: "uiOracleReasoning", key: "uiOracleReasoning", value: "xhigh", other: "high" },
  { name: "status flag", key: "statusRequiresApprovedPlan.in_review", value: true, other: false },
];

it.each(ROWS)("$name takes the current manager's one-use authorization and nothing else", async ({ key, value, other, before }) => {
  const f = await fixture();
  await before?.(f);
  const initial = await f.get(key);
  const otherProject = await f.get(key, f.otherId);
  expect(initial).not.toEqual(value);
  const expected = key === "activeCardLimit" ? 0 : undefined;
  const extra = expected === undefined ? {} : { expected };

  // Agents without an authorization, whoever they claim to be, are told who changes it.
  await expect(f.set(key, value, undefined, extra)).rejects.toThrow(CLOSED);
  await expect(f.set(key, value, undefined, extra, PLUGIN_CALLER)).rejects.toThrow(CLOSED);
  for (const threadId of [undefined, AGENT, MANAGER]) {
    const refused = await f.cli(["config", "set", key, JSON.stringify(value), "--project", "EXA", "--json"], threadId);
    expect(refused.exitCode).toBe(1);
    expect(JSON.parse(refused.stdout).error.code).toBe("owner_only");
  }
  // Only the manager of this project, as the host names the caller, can prepare one.
  for (const caller of [AGENT, OTHER_MANAGER, ""]) {
    const refused = await f.tool({ key, value, ...extra }, caller);
    expect(refused.ref).toBeUndefined();
    expect(refused.result).toMatchObject({ isError: true });
  }
  expect(f.grants()).toBe(0);

  const ref = await f.grant(key, value, expected);
  await expect(f.set(key, value, "wbsr_forged", extra)).rejects.toThrow(/unknown/);
  await expect(f.rpc("config.set", { projectId: f.otherId, key, value, authorization: ref, ...extra })).rejects.toThrow(/another project|not in this project/);
  await expect(f.set(key, other, ref, extra)).rejects.toThrow(/different change|already|Invalid|unavailable/);
  expect(await f.get(key)).toEqual(initial);
  expect(f.grants()).toBe(1);

  const written = await f.cli(["config", "set", key, JSON.stringify(value), "--project", "EXA", "--authorization", ref, "--json", ...(expected === undefined ? [] : ["--expected-revision", "0"])], AGENT);
  expect(written.exitCode, written.stderr).toBe(0);
  expect(JSON.parse(written.stdout)).toEqual({ projectId: f.id, key, value });
  expect(await f.get(key)).toEqual(value);
  expect(f.grants()).toBe(0);
  await expect(f.set(key, value, ref, extra)).rejects.toThrow(/unknown|used/);
  expect(f.harness.logEntries).toContainEqual({ level: "info", message: `project setting ${key} for EXA changed by manager @thread:${MANAGER}` });
  // The other project is untouched.
  expect(await f.get(key, f.otherId)).toEqual(otherProject);
});

it("accepts the same authorization over RPC from a plugin caller, lists every key, and clears the Oracle binding in one write", async () => {
  const f = await fixture();
  const ref = await f.grant("oracleThread", "thr_oracle");
  await f.set("oracleThread", "thr_oracle", ref, {}, PLUGIN_CALLER);
  expect((await f.rpc("config.get", { projectId: f.id })).values).toMatchObject({
    oracleMode: "test", oracleThread: "thr_oracle", oracleProject: BB_PROJECT,
    "statusRequiresApprovedPlan.in_review": false, "statusRequiresApprovedPlan.done": false,
  });
  await expect(f.set("oracleProject", BB_PROJECT)).rejects.toThrow(/read-only/);
  await f.set("oracleThread", null, await f.grant("oracleThread", null));
  expect(await f.get("oracleThread")).toBeNull();
  expect(await f.get("oracleProject")).toBeNull();
  await expect(f.get("statusRequiresApprovedPlan.nowhere")).rejects.toThrow(/not in this project/);
  expect((await f.tool({ key: "statusRequiresApprovedPlan.nowhere", value: true })).text).toMatch(/not in this project/);
});

it("changes one status flag and keeps the other statuses", async () => {
  const f = await fixture();
  await f.set("planning", "required", await f.grant("planning", "required"));
  const before = f.tasks.getProject(f.id)!.statuses!;
  expect(before.filter((status) => status.requiresApprovedPlan).map((status) => status.id)).toContain("in_review");
  await f.set("statusRequiresApprovedPlan.in_review", false, await f.grant("statusRequiresApprovedPlan.in_review", false));
  const after = f.tasks.getProject(f.id)!.statuses!;
  expect(after.map(({ requiresApprovedPlan: _flag, ...status }) => status)).toEqual(before.map(({ requiresApprovedPlan: _flag, ...status }) => status));
  expect(after).toEqual(before.map((status) => status.id === "in_review" ? { id: status.id, name: status.name } : status));
  for (const [id, reason] of [["canceled", /canceled status can never/], ["nowhere", /not in this project/]] as const) {
    const key = `statusRequiresApprovedPlan.${id}`;
    expect((await f.tool({ key, value: true })).text).toMatch(reason);
    await expect(f.set(key, true, "wbsr_forged")).rejects.toThrow(reason);
    await expect(f.set(key, true)).rejects.toThrow(CLOSED);
  }
  expect(f.grants()).toBe(0);
});

it("refuses a plugin caller's closed write on every owner route and takes it on config.set with an authorization", async () => {
  const f = await fixture();
  await f.rpc("updateProject", { projectId: f.id, planFreeze: "on" });
  const statuses = f.tasks.getProject(f.id)!.statuses ?? DEFAULT_TASK_STATUSES;
  const flagged = statuses.map((status) => status.id === "in_review" ? { ...status, requiresApprovedPlan: true } : status);
  // [owner route, its input, the same change as a config key and value], in an order one manager can apply.
  const writes: [string, Record<string, unknown>, string, unknown][] = [
    ["updateProject", { statuses: flagged }, "statusRequiresApprovedPlan.in_review", true],
    ["updateProject", { planning: "required" }, "planning", "required"],
    ["updateProject", { maxPlanIterations: 7 }, "maxPlanIterations", 7],
    ["updateProject", { planExemptionPolicy: "manager" }, "planExemptionPolicy", "manager"],
    ["updateProject", { sessionRoleInstructions: "Keep the report short" }, "sessionRoleInstructions", "Keep the report short"],
    ["updateProject", { planFreeze: "off" }, "planFreeze", "off"],
    ["updateProject", { strictPlanning: "off" }, "strictPlanning", "off"],
    ["updateActiveCardLimit", { limit: 3, expectedRevision: 0 }, "activeCardLimit", 3],
    ["updateActiveCardAuto", { key: "activeCardLimitAuto", value: "on" }, "activeCardLimitAuto", "on"],
    ["updateActiveCardAuto", { key: "activeCardLimitMin", value: 2 }, "activeCardLimitMin", 2],
    ["updateActiveCardAuto", { key: "activeCardLimitMax", value: 4 }, "activeCardLimitMax", 4],
    ["updatePauseMode", { mode: "on" }, "autoPause", "on"],
    ["updateQueueMode", { mode: "off" }, "queueMode", "off"],
    ["updateAttentionMode", { mode: "live" }, "attentionMode", "live"],
    ["updateOracleMode", { mode: "autonomous" }, "oracleMode", "autonomous"],
    ["updateOracleBinding", { bbProjectId: BB_PROJECT, threadId: "thr_oracle" }, "oracleThread", "thr_oracle"],
    ["updateOracleCardSetting", { key: "sessionType", value: "card" }, "oracleSessionType", "card"],
    ["updateOracleCardSetting", { key: "cardProject", value: "proj_oracle" }, "oracleCardProject", "proj_oracle"],
    ["updateOracleCardSetting", { key: "tier", value: "fast" }, "oracleTier", "fast"],
    ["updateOracleCardSetting", { key: "reasoning", value: "medium" }, "oracleReasoning", "medium"],
    ["updateAttentionManager", { manager: "thr_next" }, "manager", "thr_next"],
  ];
  const all = async () => (await f.rpc("config.get", { projectId: f.id })).values;
  const before = await all();
  for (const [method, input, key] of writes)
    await expect(f.rpc(method, { projectId: f.id, ...input }, PLUGIN_CALLER), key).rejects.toThrow(CLOSED);
  // One closed field refuses the whole update.
  await expect(f.rpc("updateProject", { projectId: f.id, name: "Renamed", planning: "required" }, PLUGIN_CALLER)).rejects.toThrow(CLOSED);
  expect(await all()).toEqual(before);
  expect(f.tasks.getProject(f.id)!.name).toBe("Example");

  for (const [, , key, value] of writes) {
    const expected = key === "activeCardLimit" ? 0 : undefined;
    // Linked only here: with a linked bb project the limit writer above would read the Spawn Gate policy.
    if (key === "attentionMode") f.db.prepare("UPDATE projects SET linked_bb_project_id=? WHERE id=?").run(BB_PROJECT, f.id);
    await f.set(key, value, await f.grant(key, value, expected), expected === undefined ? {} : { expected }, PLUGIN_CALLER);
    expect(await f.get(key), key).toEqual(value);
  }
});

it("leaves a plugin caller the other project fields and open directions, and the owner app everything", async () => {
  const f = await fixture();
  const plugin = (method: string, input: Record<string, unknown>) => f.rpc(method, { projectId: f.id, ...input }, PLUGIN_CALLER);
  await f.rpc("updateProject", { projectId: f.id, planning: "required" }, { experimental_caller: { kind: "client" } });
  const stored = f.tasks.getProject(f.id)!.statuses!;
  const unflagged = stored.map(({ requiresApprovedPlan: _flag, ...status }) => status);
  await plugin("updateProject", { name: "Renamed", planFreeze: "on" });
  await plugin("updateProject", { strictPlanning: "on" });
  // A list that repeats the stored flags, or names none, changes none.
  await plugin("updateProject", { statuses: stored });
  await plugin("updateProject", { statuses: [...unflagged, { id: "parked", name: "Parked" }] });
  await plugin("updatePauseMode", { mode: "off" });
  expect(f.tasks.getProject(f.id)).toMatchObject({ name: "Renamed", planFreeze: "on" });
  // The new status takes its default; the stored ones keep their flags.
  expect(f.tasks.getProject(f.id)!.statuses!.filter((status) => status.id !== "parked")).toEqual(stored);
  for (const added of [true, false])
    await expect(plugin("updateProject", { statuses: [...stored, { id: "extra", name: "Extra", requiresApprovedPlan: added }] })).rejects.toThrow(CLOSED);
  await expect(plugin("updateProject", { statuses: stored.map((status) => status.id === "in_review" ? { ...status, requiresApprovedPlan: false } : status) })).rejects.toThrow(CLOSED);
});

it.each([["planFreeze", "on"], ["strictPlanning", "on"], ["autoPause", "off"]] as const)("checks and uses up an authorization passed for %s %s, which needs none", async (key, value) => {
  const f = await fixture();
  if (key === "autoPause") await f.set(key, "on", await f.grant(key, "on"));
  const initial = await f.get(key);
  await expect(f.set(key, value, "wbsr_forged")).rejects.toThrow(/unknown/);
  await expect(f.set(key, value, await f.grant("planning", "required"))).rejects.toThrow(/different change/);
  expect(await f.get(key)).toBe(initial);
  const ref = await f.grant(key, value);
  await f.set(key, value, ref);
  expect(await f.get(key)).toBe(value);
  await expect(f.set(key, value, ref)).rejects.toThrow(/unknown|used/);
});

it("refuses an expired authorization, a change made meanwhile and a manager who left and came back", async () => {
  const f = await fixture();
  vi.useFakeTimers({ toFake: ["Date"] });
  const expired = await f.grant("planning", "required");
  vi.setSystemTime(Date.now() + 6 * 60_000);
  await expect(f.set("planning", "required", expired)).rejects.toThrow(/expired/);
  vi.useRealTimers();

  const stale = await f.grant("planning", "optional");
  await f.rpc("updateProject", { projectId: f.id, planning: "required" });
  await expect(f.set("planning", "optional", stale)).rejects.toThrow(/current value changed/);
  expect(await f.get("planning")).toBe("required");

  const flags = await f.grant("strictPlanning", "off");
  await f.rpc("updateProject", { projectId: f.id, planFreeze: "on" });
  await expect(f.set("strictPlanning", "off", flags)).rejects.toThrow(/current value changed/);

  const returned = await f.grant("planning", "optional");
  await f.rpc("updateAttentionManager", { projectId: f.id, manager: AGENT });
  await expect(f.set("planning", "optional", returned)).rejects.toThrow(/stale/);
  await f.rpc("updateAttentionManager", { projectId: f.id, manager: MANAGER });
  await expect(f.set("planning", "optional", returned)).rejects.toThrow(/different change/);
  expect(await f.get("planning")).toBe("required");
});

it("validates values with one validator and keeps the authorization when the write fails", async () => {
  const f = await fixture();
  for (const [key, value] of [["maxPlanIterations", 0], ["maxPlanIterations", "5"], ["planning", "always"], ["manager", "example"], ["activeCardLimit", 101], ["statusRequiresApprovedPlan.done", "yes"], ["sessionRoleInstructions", "я".repeat(501)], ["sessionRoleInstructions", "-----BEGIN PRIVATE KEY-----"], ["ownerLanguage", "ru"], ["autoPause", "ab"]] as const) {
    const refused = await f.tool({ key, value, ...(key === "activeCardLimit" ? { expected: 0 } : {}) });
    expect(refused.ref, key).toBeUndefined();
  }
  expect((await f.tool({ key: "activeCardLimit", value: 2 })).text).toMatch(/pass expected/);
  expect((await f.tool({ key: "activeCardLimit", value: 2, expected: 4 })).text).toMatch(/at revision 0, not 4.*config get activeCardLimitRevision/);
  expect((await f.tool({ key: "planning", value: "required", expected: 0 })).text).toMatch(/does not accept expected/);
  expect(f.grants()).toBe(0);
  await expect(f.set("autoPause", "ab")).rejects.toThrow(/trial was ended/);
  await expect(f.set("maxPlanIterations", "many", "wbsr_forged")).rejects.toThrow(/Invalid value/);
  await expect(f.set("planning", "required", "wbsr_forged", { expected: 1 })).rejects.toThrow(/does not accept expected/);
  await expect(f.set("ownerLanguage", "ru", "wbsr_forged")).rejects.toThrow(/manager-only setting/);

  // Null is a number setting's own value, never the text "null".
  await f.set("maxPlanIterations", 9, await f.grant("maxPlanIterations", 9));
  const cleared = await f.grant("maxPlanIterations", null);
  expect((await f.cli(["config", "set", "maxPlanIterations", "null", "--project", "EXA", "--authorization", cleared])).exitCode).toBe(0);
  expect(await f.get("maxPlanIterations")).toBeNull();

  f.threads.set("thr_gone", { archivedAt: 1 });
  const unusable = await f.grant("manager", "thr_gone");
  await expect(f.set("manager", "thr_gone", unusable)).rejects.toThrow();
  const oracle = await f.grant("oracleThread", "thr_gone");
  await expect(f.set("oracleThread", "thr_gone", oracle)).rejects.toThrow(/unavailable/);
  expect(await f.get("manager")).toBe(MANAGER);
  expect(f.grants()).toBe(2);
});

it("lets one of two simultaneous writes use an authorization", async () => {
  const f = await fixture();
  const ref = await f.grant("manager", "thr_next");
  const results = await Promise.allSettled([f.set("manager", "thr_next", ref), f.set("manager", "thr_next", ref)]);
  expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(await f.get("manager")).toBe("thr_next");
});

it("drops the manager's Oracle write when the owner chose another thread during its host read", async () => {
  const f = await fixture();
  const ref = await f.grant("oracleThread", "thr_slow");
  let open = () => {};
  f.gates.set("thr_slow", new Promise<void>((resolve) => { open = resolve; }));
  const pending = f.set("oracleThread", "thr_slow", ref);
  const refused = expect(pending).rejects.toThrow(/superseded/);
  await f.rpc("updateOracleBinding", { projectId: f.id, bbProjectId: BB_PROJECT, threadId: "thr_owner" });
  open();
  await refused;
  expect(await f.get("oracleThread")).toBe("thr_owner");
  expect(f.grants()).toBe(1);
});

it("keeps the limit's revision check and records the manager in the audit", async () => {
  const f = await fixture();
  const ref = await f.grant("activeCardLimit", 2, 0);
  await f.rpc("updateActiveCardLimit", { projectId: f.id, limit: 5, expectedRevision: 0 });
  await expect(f.set("activeCardLimit", 2, ref, { expected: 0 })).rejects.toThrow(/changed since it was read/);
  expect(await f.get("activeCardLimit")).toBe(5);
  expect(f.grants()).toBe(1);
  await f.set("activeCardLimit", 2, await f.grant("activeCardLimit", 2, 1), { expected: 1 });
  expect(listAudit(f.db, f.id, 1)[0]).toMatchObject({ actor: MANAGER, path: "manager setting", outcome: "limit_changed", cause: "limit 5 → 2" });
});

it("keeps what every agent could already do, and strictPlanning still sets plan freeze", async () => {
  const f = await fixture();
  await f.set("planFreeze", "on", undefined, {}, PLUGIN_CALLER);
  expect(await f.get("planFreeze")).toBe("on");
  await f.set("strictPlanning", "off", await f.grant("strictPlanning", "off"));
  expect(await f.get("planFreeze")).toBe("off");
  await f.set("strictPlanning", "on");
  expect(await f.get("planFreeze")).toBe("on");
  await f.set("autoPause", "on", await f.grant("autoPause", "on"));
  await f.set("autoPause", "off");
  expect(await f.get("autoPause")).toBe("off");
  const planning = await f.cli(["project", "update", "EXA", "--planning", "required", "--json"], MANAGER);
  expect(JSON.parse(planning.stdout).error).toMatchObject({ code: "owner_only", message: expect.stringMatching(CLOSED) });
  expect(await f.get("planning")).toBe("off");
});

it("keeps a status's approved-plan flag when an agent's role edit would make that status canceled", async () => {
  const f = await fixture();
  await f.rpc("updateProject", { projectId: f.id, planning: "required" });
  const statuses = [...f.tasks.getProject(f.id)!.statuses!, { id: "parked", name: "Parked", requiresApprovedPlan: true }];
  await f.rpc("updateProject", { projectId: f.id, statuses });
  const stored = () => f.tasks.getProject(f.id)!;
  const before = stored();
  const workflowPolicy = { ...getWorkflowPolicy(before), canceledStatus: "parked" };

  await expect(f.rpc("updateProject", { projectId: f.id, workflowPolicy }, PLUGIN_CALLER)).rejects.toThrow(/clear the approved-plan requirement of status `parked`.*project manager or the owner/);
  for (const threadId of [AGENT, MANAGER]) {
    const refused = await f.cli(["project", "update", "EXA", "--set-role", "canceledStatus=parked", "--json"], threadId);
    expect(JSON.parse(refused.stdout).error).toMatchObject({ code: "owner_only", message: expect.stringContaining("statusRequiresApprovedPlan.parked") });
  }
  expect(stored().statuses).toEqual(before.statuses);
  expect(stored().workflowPolicy).toEqual(before.workflowPolicy);

  // With the flag cleared by authorization, the same role edit is an ordinary one.
  await f.set("statusRequiresApprovedPlan.parked", false, await f.grant("statusRequiresApprovedPlan.parked", false));
  const moved = await f.cli(["project", "update", "EXA", "--set-role", "canceledStatus=parked"], AGENT);
  expect(moved.exitCode, moved.stderr).toBe(0);
  expect(getWorkflowPolicy(stored()).canceledStatus).toBe("parked");
});

it("renames a label through CLI and RPC, keeping its identity and unique names", async () => {
  const f = await fixture();
  expect((await f.cli(["label", "create", "--project", "EXA", "--name", "bug"])).exitCode).toBe(0);
  expect((await f.cli(["label", "create", "--project", "EXA", "--name", "chore"])).exitCode).toBe(0);
  const labels = async () => (await f.rpc("listLabels", { projectId: f.id })).labels as { id: string; name: string }[];
  const bug = (await labels()).find((label) => label.name === "bug")!;
  const renamed = await f.cli(["label", "rename", "bug", "--name", "defect", "--project", "EXA"], AGENT);
  expect(renamed.exitCode, renamed.stderr).toBe(0);
  expect((await labels()).find((label) => label.id === bug.id)!.name).toBe("defect");
  expect((await f.cli(["label", "rename", bug.id, "--name", "Chore", "--project", "EXA"])).exitCode).not.toBe(0);
  expect((await f.cli(["label", "rename", "defect", "--name", "other", "--project", "OTH"])).exitCode).not.toBe(0);
  await f.rpc("updateLabel", { labelId: bug.id, name: "regression" }, PLUGIN_CALLER);
  expect((await labels()).map((label) => label.name)).toEqual(["chore", "regression"]);
});

it("names the Definition of done tool when dodEnabled has no authorization", async () => {
  const f = await fixture();
  await expect(f.set("dodEnabled", "on")).rejects.toThrow(/work_board_authorize_dod/);
});
