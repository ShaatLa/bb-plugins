import { vi } from "vitest";
import { MANAGER, setup } from "../attention/fixtures";
import { receiptPolling } from "../steer";
import { registerTasksCli } from "../cli";
import { registerStaffing, STAFFING_TOOL } from "./index";
import { STAFFING_GATE_METHODS_V2, type StaffingOutcomeV2 } from "../shared/staffing-v2";
import { attemptDigestV2 } from "./peer-v2";
import type { SpawnOutcome } from "../shared/staffing";

export const fixtures: { dispose: () => unknown }[] = [];
export { MANAGER };
export const LEAD = "thr_lead", PLANNER = "thr_planner", OTHER = "thr_other";
const GATE = { kind: "plugin", pluginId: "spawn-gate" } as const;
export const INPUTS = { task: "Implement the example change" };
export const rpcError = (code: string, message: string) => Object.assign(new Error(message), { code });

type Profile = { key: string; label: string; heavy: boolean; status: "available" | "invalid" | "unverified" };

export function fixture() {
  receiptPolling.tries = 1; receiptPolling.delayMs = 0;
  const f = setup();
  fixtures.push(f);
  f.threads.sendMode = "inline";
  const { db, bb, store, harness, threads } = f;
  const world = {
    profiles: [
      { key: "light", label: "Light", heavy: false, status: "available" },
      { key: "standard", label: "Standard", heavy: false, status: "available" },
      { key: "strong", label: "Strong", heavy: true, status: "available" },
      { key: "broken", label: "Broken", heavy: false, status: "invalid" },
    ] as Profile[],
    revision: "rev-1",
    catalogFail: undefined as Error | undefined,
    tokenomosFail: false,
    heavy: { share: 0.2 as number | null, target: 0.5 as number | null },
    gateInstalled: true,
    /** Only the start methods are missing (an older Spawn Gate). */
    startUnsupported: false,
    /** A method the staffing fixture does not itself fake (another plugin's peer call): an answer, or `undefined` to leave it to the fixture. */
    peer: undefined as ((args: { pluginId: string; method: string; input: unknown }) => Promise<unknown> | unknown) | undefined,
    /** Calls the fake Spawn Gate saw, in order: method and attempt id. */
    calls: [] as { method: string; attemptId: string }[],
    claims: [] as { attemptId: string; status: string; reasonCode?: string }[],
    /** What `staffing.start.v1` / `staffing.emergency.start.v1` answer after reading the claim, like the real receiver; throw to lose the answer. */
    answer: undefined as ((attemptId: string, method: string) => Promise<SpawnOutcome> | SpawnOutcome) | undefined,
    outcomes: new Map<string, SpawnOutcome>(),
    v2: false,
    beforeV2Claim: undefined as (() => void) | undefined,
    catalogV2: { projectId: "proj_example", revision: "v2-r1", state: "ready", choices: [{ role: "executor", strength: "strong", efforts: ["medium", "high"] }] },
    v2Answer: undefined as ((attemptId: string, digest: string, method: string) => Promise<StaffingOutcomeV2> | StaffingOutcomeV2) | undefined,
    v2Outcomes: new Map<string, StaffingOutcomeV2>(),
    cost: 1.5 as number | null,
    costPartial: false,
    /** The child thread of every Tokenomos cost read, in order. */
    costCalls: [] as string[],
  };
  const started = (attemptId: string, threadId = "thr_child", extra: Record<string, unknown> = {}): SpawnOutcome => ({
    attemptId, status: "started", threadId, actual: { tier: "medium", providerId: "codex", modelId: "model-a", effort: "high" }, catalogRevision: "rev-1", attachment: "confirmed", ...extra,
  } as SpawnOutcome);
  harness.sdk.stub("plugins.callRpc", async (args: { pluginId: string; method: string; input: { attemptId?: string }; outputSchema: { parse: (value: unknown) => unknown } }) => {
    const parse = (value: unknown) => args.outputSchema.parse(value);
    const peered = await world.peer?.(args);
    if (peered !== undefined) return peered;
    if (args.pluginId === "tokenomos") {
      if (world.tokenomosFail) throw rpcError("handler_error", "tokenomos down");
      if (args.method === "limits.get") return parse({ accounts: [{ providerId: "codex", status: "ok", windows: [{ id: "week", kind: "weekly", usedPercent: 40, elapsedShare: 0.5, pace: 0.8, forecastPercent: 80, room: true }] }] });
      if (args.method === "limits") return parse({ heavyTarget: world.heavy.target, accounts: [{ windows: [{ usage: { heavyShare: world.heavy.share } }] }] });
      if (args.method === "costs.sum") { world.costCalls.push((args.input as unknown as { threadIds: string[] }).threadIds[0]!); return parse({ cost: { usd: world.cost, partial: world.costPartial } }); }
    }
    if (args.pluginId !== "spawn-gate") throw rpcError("plugin_not_found", "no such plugin");
    if (!world.gateInstalled) throw rpcError("unknown_method", "unknown method");
    const attemptId = args.input.attemptId ?? "";
    if (args.method === "profiles.list.v1") {
      if (world.catalogFail) throw world.catalogFail;
      return parse({ revision: world.revision, profiles: world.profiles });
    }
    if (args.method.endsWith(".v2")) {
      if (!world.v2) throw rpcError("unknown_method", "unknown method");
      if (args.method === "staffing.capabilities.v2") return parse({ protocol: 2, methods: [...STAFFING_GATE_METHODS_V2] });
      if (args.method === "staffing.catalog.v2") return parse(world.catalogV2);
      if (args.method === "staffing.outcome.v2") return parse(world.v2Outcomes.get(attemptId) ?? { attemptId, status: "missing" });
      world.calls.push({ method: args.method, attemptId });
      world.beforeV2Claim?.();
      const claim = await harness.callRpc("staffing.claim.get.v2", { attemptId }, { experimental_caller: GATE }) as Awaited<ReturnType<typeof service.claimGetV2>>;
      if (claim.status !== "ready") {
        const refused = { attemptId, status: "refused", reasonCode: "stale_claim",
          claimDigest: claim.status === "held" ? attemptDigestV2(claim.binding) : null, message: "No ready v2 binding" } as const;
        world.v2Outcomes.set(attemptId, refused);
        return parse(refused);
      }
      const digest = attemptDigestV2(claim.binding);
      const explicit = claim.binding.kind === "emergency" && claim.binding.selection.kind === "explicit";
      const outcome = await (world.v2Answer?.(attemptId, digest, args.method) ?? {
        attemptId, claimDigest: digest, status: "started", threadId: "thr_child",
        actual: { tier: "strong", providerId: "codex", modelId: "model-a", effort: "high", familyKey: explicit ? null : "strong-family", hostId: "host_fixture", environmentId: null },
        catalogRevision: explicit ? null : "v2-r1", attachment: "pending", selectionReason: "Fixture verified choice",
      });
      world.v2Outcomes.set(attemptId, outcome as StaffingOutcomeV2);
      return parse(outcome);
    }
    if (args.method === "staffing.outcome.v1") return parse(world.outcomes.get(attemptId) ?? { attemptId, status: "missing" });
    if (world.startUnsupported) throw rpcError("unknown_method", "unknown method");
    world.calls.push({ method: args.method, attemptId });
    const claim = await harness.callRpc("staffing.claim.get.v1", { attemptId }, { experimental_caller: GATE }) as { status: string; reasonCode?: string };
    world.claims.push({ attemptId, status: claim.status, ...(claim.reasonCode ? { reasonCode: claim.reasonCode } : {}) });
    if (claim.status !== "ready") {
      const outcome: SpawnOutcome = { attemptId, status: "refused", reasonCode: "stale_claim", message: `held (${claim.reasonCode ?? claim.status})` };
      world.outcomes.set(attemptId, outcome);
      return parse(outcome);
    }
    const outcome = world.answer ? await world.answer(attemptId, args.method) : started(attemptId);
    world.outcomes.set(attemptId, outcome);
    return parse(outcome);
  });
  const project = f.tracker;
  db.prepare("UPDATE projects SET planning='required' WHERE id=?").run(project.id);
  registerTasksCli(bb, store, { name: "Work Board", version: "test" });
  const service = registerStaffing(bb, store);
  const card = (title = "Example", status: "todo" | "in_progress" = "in_progress") => f.card(title, status);
  const task = card();
  const attach = (threadId: string, role: string | null, taskId = task.id, live = "idle") =>
    db.prepare("INSERT OR REPLACE INTO task_threads(id, task_id, thread_id, preset_name, title, live_status, attached_at, updated_at, role) VALUES (?, ?, ?, 'x', 'Session', ?, ?, ?, ?)").run(`link_${threadId}_${taskId}`, taskId, threadId, live, new Date().toISOString(), new Date().toISOString(), role);
  const plan = (state = "approved", taskId = task.id, author: string | null = PLANNER, approvedAt = new Date().toISOString()) =>
    db.prepare(`INSERT OR REPLACE INTO task_plans(task_id, version, body, state, updated_at, author_kind, author_thread, author_name, approved_version, approved_at) VALUES (?, 1, '# Plan', ?, ?, 'agent', ?, 'Planner', ?, ?)`)
      .run(taskId, state, new Date().toISOString(), author, state === "approved" ? 1 : null, state === "approved" ? approvedAt : null);
  const act = async (caller: string, input: Record<string, unknown>, tool = STAFFING_TOOL) => {
    const result = await harness.callAgentTool(tool, input, { threadId: caller } as never) as unknown;
    const text = typeof result === "string" ? result : (result as { content: { text: string }[] }).content[0]!.text;
    return { text, refused: typeof result !== "string" && (result as { isError?: boolean }).isError === true };
  };
  const ok = async (caller: string, input: Record<string, unknown>) => { const result = await act(caller, input); if (result.refused) throw new Error(`refused: ${result.text}`); return result.text; };
  /** The standard path to a started session: roles declared, both sides propose the same profile. */
  const agreeOn = async (profile = "standard", role = "executor") => {
    await ok(LEAD, { action: "declare", key: task.key, roles: [{ role, reason: "Implementation work" }] });
    await ok(LEAD, { action: "propose", key: task.key, role, profile, reason: "Fits the card", inputs: INPUTS });
    await ok(PLANNER, { action: "propose", key: task.key, role, profile, reason: "Matches the plan" });
  };
  const enable = () => f.call("updateStaffingSetting", { projectId: project.id, enabled: true });
  const sweep = () => service.sweep();
  /** The attempts of the card as `getStaffing` lists them (the owner's Staffing tab), oldest first, with the snake_case names the tests use. */
  const attempts = () => service.view(task.id).rounds.flatMap((round) => round.roles.flatMap((role) => role.attempts.map((attempt) => ({ attempt_id: attempt.attemptId, kind: attempt.kind, state: attempt.state, reason_code: attempt.reasonCode, thread_id: attempt.threadId, attachment: attempt.attachment, role: role.role, created_at: attempt.createdAt })))).sort((a, b) => a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0);
  /** The stored claim of each attempt (binding, protocol, expected digest, launch receipt): what Spawn Gate is later handed and must echo, kept only where those values themselves are asserted. */
  const bindings = () => db.prepare<[], { attempt_id: string; binding: string; protocol: number; expected_digest: string | null; receipt: string | null }>("SELECT attempt_id, binding, protocol, expected_digest, receipt FROM staffing_attempts ORDER BY rowid").all();
  const events = (kind?: string) => (service.eventsOf(task.id)).filter((event) => !kind || event.kind === kind);
  const sentTo = (threadId: string) => threads.requests.filter((request) => request.threadId === threadId && /staffing|launch roles|profile/i.test(request.text)).map((request) => request.text);
  /** Ready for staffing: linked, planning on, plan approved, a lead and a planner attached, a manager configured, the setting on. */
  // The startup pass is let through first, so it cannot run in the middle of a test.
  const ready = async () => { await service.sweep(); plan(); attach(LEAD, "lead"); attach(PLANNER, "planner"); await enable(); };
  return { ...f, world, started, service, task, project, card, attach, plan, act, ok, agreeOn, enable, sweep, attempts, bindings, events, sentTo, ready, MANAGER, vi, run: (args: string[]) => harness.runCli(args), claim: (attemptId: string, caller: Record<string, unknown> = GATE) => harness.callRpc("staffing.claim.get.v1", { attemptId }, { experimental_caller: caller } as never) as Promise<any> };
}
