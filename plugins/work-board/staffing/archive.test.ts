import { afterEach, describe, expect, it } from "vitest";
import {
  archiveEvent, archiveStaffingSchema, assertNoLocalStaffingCollision, assertStaffingArchive, captureStaffingProject, exportedKinds, launchIdentity, outcomeEventKind, projectOutcome, PROJECTIONS,
  PROPOSAL_REASON_MAX, restoreStaffing, staffingRecordProblem, type ArchiveStaffing,
} from "./archive";
import { EVENT_KINDS } from "./events";
import { fixture, fixtures, INPUTS, LEAD, PLANNER, rpcError } from "./fixture";
import { awsPairHit, AWS_KEY_ID, isSafeText, safeText, secretHits, WITHHELD } from "./secret-scan";
import { staffingTimeouts } from "./service";
import { appendEvent } from "./store";

afterEach(async () => { staffingTimeouts.outcomeRecheckMs = 15 * 60_000; await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

const SENTINELS = { task: "SENTINEL_TASK_TEXT", boundary: "SENTINEL_BOUNDARY_TEXT", consumers: "SENTINEL_CONSUMERS_TEXT", brief: "SENTINEL_BRIEF_TEXT", environmentId: "env_SENTINEL_ENVIRONMENT", aboveDefault: "SENTINEL_ABOVE_DEFAULT_REASON", message: "Bearer SENTINEL_RPC_TOKEN host.example.invalid prompt-fragment" };
const sha = async (text: string) => (await import("node:crypto")).createHash("sha256").update(text, "utf8").digest("hex");

/** A card that went through every live path: an automatic start with a fallback, a mismatch with a refusal and a manual start, a cap hold, then Done with outcomes. */
async function history(f: ReturnType<typeof fixture>) {
  await f.ready();
  const inputs = { task: SENTINELS.task, boundary: SENTINELS.boundary, consumers: SENTINELS.consumers, brief: SENTINELS.brief, environment: { kind: "worktree", baseBranch: "release/example" } };
  const roleOf = (attemptId: string) => f.db.prepare<[string], { role: string }>("SELECT role FROM staffing_attempts WHERE attempt_id=?").get(attemptId)!.role;
  let caps = 1;
  f.world.answer = (attemptId, method) => {
    const role = roleOf(attemptId);
    if (role === "executor") return f.started(attemptId, "thr_exec", { attachment: "pending", fallbackReason: "provider-a is at 91% of its weekly pace, provider-b is under it" });
    if (role === "designer") return method === "staffing.start.v1" ? ({ attemptId, status: "refused", reasonCode: "profile_invalid", message: SENTINELS.message }) as never : f.started(attemptId, "thr_design");
    return caps-- > 0 ? ({ attemptId, status: "held", reasonCode: "project_active_card_limit", message: SENTINELS.message }) as never : f.started(attemptId, "thr_qa");
  };
  await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Implementation" }, { role: "designer", reason: "Mockups" }, { role: "qa", reason: "Checks" }] });
  for (const role of ["executor", "qa"]) {
    await f.ok(LEAD, { action: "propose", key: f.task.key, role, profile: "standard", reason: "Fits the card", inputs });
    await f.ok(PLANNER, { action: "propose", key: f.task.key, role, profile: "standard", reason: "Matches the plan" });
  }
  await f.ok(LEAD, { action: "propose", key: f.task.key, role: "designer", profile: "light", reason: "Simple", inputs });
  await f.ok(PLANNER, { action: "propose", key: f.task.key, role: "designer", profile: "standard", reason: "Shared components" });
  const revision = (await f.call("getStaffing", { taskId: f.task.id })).rounds[0].roles.find((r: { role: string }) => r.role === "designer").revision;
  await f.ok(LEAD, { action: "decide", key: f.task.key, role: "designer", choose: "planner", reason: "The planner knows the code", expectedRevision: revision });
  await f.sweep(); await f.sweep();
  await f.ok(LEAD, { action: "emergency", key: f.task.key, role: "designer", reason: "The profile is invalid for now", providerId: "codex", modelId: "model-a", effort: "high" });
  await f.sweep(); await f.sweep();
  staffingTimeouts.outcomeRecheckMs = 0;
  f.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(f.task.id);
  f.world.costPartial = true;
  await f.sweep();
  f.world.costPartial = false; f.world.cost = 2;
  await f.sweep();
  return inputs;
}
const exported = (f: ReturnType<typeof fixture>) => captureStaffingProject(f.db, f.project.id).get(f.task.id)!;
const strings = (value: unknown): string[] => { const out: string[] = []; JSON.stringify(value, (_k, v) => { if (typeof v === "string") out.push(v); return v; }); return out; };

describe("the projection vocabulary", () => {
  it("has exactly one entry per live event kind, with the claim and the two fulfilment events as the only local-only kinds", () => {
    expect(Object.keys(PROJECTIONS).sort()).toEqual([...EVENT_KINDS].sort());
    expect(exportedKinds().filter((entry) => !entry.exported).map((entry) => entry.kind)).toEqual(["claim", "fulfillment_reopened", "fulfilled_retry_requested"]);
    expect(EVENT_KINDS).toHaveLength(23);
  });

  it("projects a stored sample of every live kind, and a version of every outcome, into a record the schema accepts, with no peer text", () => {
    const actual = { providerId: "provider-a", modelId: "model-a", effort: "high", tier: "medium" };
    const quota = { source: "tokenomos", observedAt: "2026-01-01T00:00:00.000Z", figures: { paceUnavailable: true } };
    const samples: Record<string, unknown> = {
      roles_declared: { roles: [{ role: "executor", reason: "Work" }], acting: false }, planner_selected: { plannerThreadId: "thr_planner", reason: "It wrote the plan" },
      proposal: { side: "lead", profile: "standard", reason: "Fits", heavy: false, catalogRevision: "a".repeat(64), quota }, mismatch: { lead: "light", planner: "standard" },
      match: { profile: "standard", how: "match", reason: "Same" }, decision: { profile: "standard", how: "lead_accept", reason: "Planner" }, override: { profile: "strong", how: "override", reason: "More" },
      retry: { reason: "Fixed", after: "profile_invalid" }, claim: { attemptId: "a1", kind: "automatic", roundRevision: 3, profile: "standard" },
      hold: { attemptId: "a1", code: "project_active_card_limit", message: SENTINELS.message, detail: SENTINELS.message },
      refusal: { attemptId: "a1", kind: "automatic", code: "gate_refused", message: SENTINELS.message, detail: SENTINELS.message },
      emergency_requested: { attemptId: "a1", reason: "By hand", selection: { kind: "explicit", providerId: "provider-a", modelId: "model-a", effort: "high" }, acting: true, previous: "catalog_unavailable" },
      successor_requested: { attemptId: "a2", previousAttemptId: "a1", previousThreadId: "thr_child", reason: "Handed off", selection: { kind: "profile", profileKey: "standard" }, acting: false, roleRevision: 3, staleAttachment: true },
      unknown: { attemptId: "a1", kind: "emergency", message: SENTINELS.message },
      started: { attemptId: "a1", kind: "automatic", profile: "standard", threadId: "thr_child", actual, catalogRevision: "a".repeat(64), fallbackReason: "pace", attachment: "pending" },
      fallback: { attemptId: "a1", profile: null, reason: "pace", actual }, attachment: { attemptId: "a1", attachment: "confirmed" }, fulfilled_elsewhere: { detail: "thr_other holds it" },
      superseded: { cause: "scope_change", detail: "free text" }, outcome: { attemptId: "a1", version: 1, cost: { usd: 1, partial: false }, reviewRounds: { value: 2, scope: "card", note: "text" } },
      outcome_update: { attemptId: "a1", version: 2, cost: { unavailable: SENTINELS.message }, reviewRounds: { value: 2, scope: "card" } },
    };
    for (const kind of EVENT_KINDS) {
      const projection = PROJECTIONS[kind];
      if (projection === "local") continue;
      const data = (projection as (value: unknown) => unknown)(samples[kind]);
      const scoped = !["roles_declared", "planner_selected", "superseded"].includes(kind);
      const parsed = archiveEvent.parse({ roundId: "r1", role: scoped ? "executor" : null, kind, actor: "Work Board", data, createdAt: "2026-01-01T00:00:00.000Z" });
      expect(JSON.stringify(parsed), kind).not.toContain("SENTINEL_RPC_TOKEN");
      expect(JSON.stringify(parsed), kind).not.toContain("detail");
    }
    // The cap hold is its code alone; refusal, unknown and holds carry no attempt id.
    expect((PROJECTIONS.hold as (d: unknown) => unknown)(samples.hold)).toEqual({ code: "project_active_card_limit" });
    expect((PROJECTIONS.unknown as (d: unknown) => unknown)(samples.unknown)).toEqual({ kind: "emergency" });
    // A successor request exports its four link fields only: the selection, revision and attachment flag stay local.
    expect((PROJECTIONS.successor_requested as (d: unknown) => unknown)(samples.successor_requested)).toEqual({ attemptId: "a2", previousAttemptId: "a1", previousThreadId: "thr_child", reason: "Handed off" });
    for (const version of [1, 2, 3]) {
      const kind = outcomeEventKind(version);
      expect(kind).toBe(version === 1 ? "outcome" : "outcome_update");
      const out = projectOutcome({ role: "executor", threadId: "thr_child", actual, cost: { usd: 1, partial: true }, reviewRounds: { value: 1 }, defects: { unavailable: true, reason: "text" }, sources: ["tokenomos costs.sum", "other"] });
      expect(out).toMatchObject({ cost: { usd: 1, partial: true }, defects: { unavailable: true }, sources: ["tokenomos costs.sum"] });
    }
  });
});

describe("the catalog-blocked manual start in the archive (r2 addendum)", () => {
  it("projects both catalog reasons for a manual start and a retry, and an unknown reason as unknown", () => {
    const emergency = PROJECTIONS.emergency_requested as (d: unknown) => unknown;
    const retry = PROJECTIONS.retry as (d: unknown) => unknown;
    for (const reason of ["catalog_unavailable", "catalog_invalid"]) {
      const asked = emergency({ attemptId: "a1", reason: "By hand", selection: { kind: "profile", profileKey: "light" }, acting: false, previous: reason });
      expect(archiveEvent.parse({ roundId: "r1", role: "executor", kind: "emergency_requested", actor: LEAD, data: asked, createdAt: "2026-01-01T00:00:00.000Z" }).data).toMatchObject({ previous: reason });
      const again = retry({ reason: "Fixed", after: reason });
      expect(archiveEvent.parse({ roundId: "r1", role: "executor", kind: "retry", actor: LEAD, data: again, createdAt: "2026-01-01T00:00:00.000Z" }).data).toMatchObject({ after: reason });
    }
    expect(emergency({ reason: "x", selection: {}, acting: false, previous: "something else" })).toMatchObject({ previous: "unknown" });
    expect(archiveEvent.safeParse({ roundId: "r1", role: "executor", kind: "emergency_requested", actor: LEAD, createdAt: "2026-01-01T00:00:00.000Z", data: { reason: "x", selection: { kind: "profile", profileKey: "light" }, acting: false, previous: "other" } }).success).toBe(false);
  });

  it("exports a live manual start that had no earlier attempt, validated, with the stored launch and nothing local", async () => {
    const f = fixture();
    await f.ready();
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Implementation" }] });
    f.world.catalogFail = rpcError("handler_error", "catalog unavailable Bearer SENTINEL_RPC_TOKEN");
    await f.ok(LEAD, { action: "emergency", key: f.task.key, role: "executor", reason: "The catalog cannot be read", providerId: "codex", modelId: "model-a", effort: "high", inputs: { task: "SENTINEL_TASK_TEXT" } });
    await f.sweep();
    const staffing = exported(f);
    expect(staffingRecordProblem(staffing)).toBeUndefined();
    expect(staffing.events.find((event) => event.kind === "emergency_requested")!.data).toMatchObject({ previous: "catalog_unavailable", selection: { kind: "explicit", providerId: "codex", modelId: "model-a", effort: "high" } });
    expect(staffing.rounds[0]!.roles[0]).toMatchObject({ state: "started", agreed: null });
    expect(staffing.launches).toHaveLength(1);
    expect(staffing.launches[0]!.identity.taskSha256).toBe(await sha("SENTINEL_TASK_TEXT"));
    const text = JSON.stringify(staffing);
    for (const absent of ["SENTINEL_RPC_TOKEN", "SENTINEL_TASK_TEXT", "outcome_checked_at", "outcomeCheckedAt", "dispatch_seq", "fence_released_at"]) expect(text, absent).not.toContain(absent);
  });

  it("keeps outcome_checked_at local: it is never exported, and an import neither carries nor invents it", async () => {
    const f = fixture();
    await history(f);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM staffing_launches WHERE outcome_checked_at IS NOT NULL").get()).not.toEqual({ n: 0 });
    const staffing = exported(f);
    expect(JSON.stringify(staffing)).not.toMatch(/outcome_?[cC]hecked/);
    const target = fixture();
    expect(restoreStaffing(target.db, target.task.id, staffing)).toBe(true);
    expect(target.db.prepare("SELECT COUNT(*) AS n FROM staffing_launches WHERE outcome_checked_at IS NOT NULL").get()).toEqual({ n: 0 });
  });
});

describe("what a card's live history exports", () => {
  it("validates against the schema and every rule for each path the live code takes, with the manual start and its missing agreement", async () => {
    const f = fixture();
    await history(f);
    const staffing = exported(f);
    expect(staffingRecordProblem(staffing)).toBeUndefined();
    expect(() => archiveStaffingSchema.parse(staffing)).not.toThrow();
    const kinds = new Set(staffing.events.map((event) => event.kind));
    for (const kind of ["roles_declared", "proposal", "match", "mismatch", "decision", "hold", "refusal", "emergency_requested", "started", "fallback", "outcome", "outcome_update"]) expect(kinds.has(kind as never), kind).toBe(true);
    expect(kinds.has("claim" as never)).toBe(false);
    expect(staffing.launches.map((launch) => [launch.role, launch.kind, launch.attachment]).sort()).toEqual([["designer", "emergency", "confirmed"], ["executor", "automatic", "pending"], ["qa", "automatic", "confirmed"]]);
    // A manual start's role has no agreement of its own to export beyond the one the earlier attempt had; the schema never requires one.
    expect(staffing.outcomes.map((o) => o.version).sort()).toEqual([1, 1, 1, 2, 2, 2]);
  });

  it("carries the SHA-256 of the task and brief and the environment's kind and base branch, and none of the inputs", async () => {
    const f = fixture();
    await history(f);
    const staffing = exported(f);
    const identity = staffing.launches.find((launch) => launch.role === "executor")!.identity;
    expect(identity).toEqual({ environment: { kind: "worktree", baseBranch: "release/example" }, taskSha256: await sha(SENTINELS.task), briefSha256: await sha(SENTINELS.brief) });
    const text = JSON.stringify(staffing);
    for (const value of [SENTINELS.task, SENTINELS.boundary, SENTINELS.consumers, SENTINELS.brief, SENTINELS.environmentId, SENTINELS.aboveDefault]) expect(text).not.toContain(value);
    expect(launchIdentity({ task: "x", environment: { kind: "existing" } })).toMatchObject({ envKind: "existing", envBaseBranch: null, briefSha256: null });
    // A base branch that trips the secret check is not exported.
    expect(launchIdentity({ task: "x", environment: { kind: "worktree", baseBranch: "ghp_" + "a".repeat(36) } }).envBaseBranch).toBeNull();
  });

  it("writes no peer or error text: the live log shows it, the export has only codes", async () => {
    const f = fixture();
    await history(f);
    const live = JSON.stringify(f.service.eventsOf(f.task.id));
    expect(live).toContain("SENTINEL_RPC_TOKEN");
    const text = JSON.stringify(exported(f));
    expect(text).not.toContain("SENTINEL_RPC_TOKEN");
    expect(text).not.toMatch(/"(message|detail|reasonCode|binding|builderInputs|prompt|token|tokenDigest|environmentId)"/);
    const holds = exported(f).events.filter((event) => event.kind === "hold").map((event) => event.data);
    expect(holds).toEqual([{ code: "project_active_card_limit" }]);
  });

  it("references an attempt only for a confirmed launch, and a 64-hex string only where a digest or catalog revision belongs", async () => {
    const f = fixture();
    await history(f);
    const staffing = exported(f);
    const confirmed = new Set(staffing.launches.map((launch) => launch.attemptId));
    for (const event of staffing.events) if ("attemptId" in event.data) expect(confirmed.has((event.data as { attemptId: string }).attemptId)).toBe(true);
    for (const outcome of staffing.outcomes) expect(confirmed.has(outcome.attemptId)).toBe(true);
    // Attempts that never started leave no id in the export.
    const unstarted = f.attempts().filter((attempt) => !confirmed.has(attempt.attempt_id)).map((attempt) => attempt.attempt_id);
    expect(unstarted.length).toBeGreaterThan(0);
    for (const id of unstarted) expect(JSON.stringify(staffing)).not.toContain(id);
    const hexAt: string[] = [];
    const walk = (value: unknown, path: string) => {
      if (typeof value === "string") { if (/(^|[^a-f0-9])[a-f0-9]{64}([^a-f0-9]|$)/.test(value)) hexAt.push(path); }
      else if (Array.isArray(value)) value.forEach((item, index) => walk(item, `${path}[${index}]`));
      else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) walk(item, `${path}.${key}`);
    };
    walk(staffing, "$");
    expect(hexAt.length).toBeGreaterThan(0);
    for (const path of hexAt) expect(path, path).toMatch(/(taskSha256|briefSha256|catalogRevision)$/);
  });

  it("is deterministic and survives an import and re-export with the identity unchanged and nothing runnable", async () => {
    const f = fixture();
    await history(f);
    const first = exported(f);
    expect(JSON.stringify(exported(f))).toBe(JSON.stringify(first));
    const target = fixture();
    expect(restoreStaffing(target.db, target.task.id, first)).toBe(true);
    const again = captureStaffingProject(target.db, target.project.id).get(target.task.id)!;
    expect(again.launches).toEqual(first.launches);
    expect(again.outcomes).toEqual(first.outcomes);
    expect(again.events).toEqual(first.events);
    expect(again.rounds.map((round) => round.roles.map((role) => role.agreed))).toEqual(first.rounds.map((round) => round.roles.map((role) => role.agreed)));
    expect(target.db.prepare("SELECT COUNT(*) AS n FROM staffing_roles WHERE inputs IS NOT NULL OR above_default_reason IS NOT NULL").get()).toEqual({ n: 0 });
    expect(target.db.prepare("SELECT COUNT(*) AS n FROM staffing_attempts").get()).toEqual({ n: 0 });
    expect(target.db.prepare("SELECT COUNT(*) AS n FROM staffing_notices").get()).toEqual({ n: 0 });
    expect(target.db.prepare("SELECT COUNT(*) AS n FROM staffing_launches WHERE fence_released_at IS NULL").get()).toEqual({ n: 0 });
    await target.ready();
    target.world.calls.length = 0;
    await target.sweep();
    expect(target.world.calls).toEqual([]);
  });

  it("has no cap on rounds, events, launches or outcomes, and a longest live proposal reason still exports", async () => {
    const f = fixture();
    await f.ready();
    const rounds = Array.from({ length: 1001 }, (_, index) => ({ id: `r${index}`, number: index + 1 }));
    const insert = f.db.prepare("INSERT INTO staffing_rounds(id, task_id, number, state, declared_by, created_at) VALUES (?, ?, ?, 'closed', 'thr_lead', '2026-01-01T00:00:00.000Z')");
    for (const round of rounds) insert.run(round.id, f.task.id, round.number);
    for (let index = 0; index < 6001; index++) appendEvent(f.db, { taskId: f.task.id, roundId: "r0", kind: "superseded", actor: "Work Board", data: { cause: "scope_change", detail: "x" } });
    f.db.prepare("INSERT INTO staffing_roles(round_id, role, state, reason, lead_profile, lead_reason, lead_by, lead_at, lead_quota, lead_catalog) VALUES ('r0', 'executor', 'waiting', 'Work', 'standard', ?, 'thr_lead', '2026-01-01T00:00:00.000Z', ?, ?)")
      .run("a".repeat(2000) + " Heavy profile: " + "b".repeat(2000), JSON.stringify({ unavailable: true, observedAt: "2026-01-01T00:00:00.000Z", reason: "ignored text" }), "c".repeat(64));
    const staffing = exported(f);
    expect(staffing.rounds).toHaveLength(1001);
    expect(staffing.events).toHaveLength(6001);
    expect(staffing.rounds[0]!.roles[0]!.leadProposal!.reason).toHaveLength(PROPOSAL_REASON_MAX);
    expect(staffing.rounds[0]!.roles[0]!.leadProposal!.quota).toEqual({ unavailable: true, observedAt: "2026-01-01T00:00:00.000Z" });
  });
});

describe("secret-check parity for exported staffing text", () => {
  const rep = (n: number, ch = "A") => ch.repeat(n);
  const b64 = (text: string) => Buffer.from(text).toString("base64url");
  // Every credential is assembled here, as in the board checker's own self-test, so this file carries none.
  const vectors: Record<string, string> = {
    "github-token": "ghp_" + rep(36), "github-token-after-underscore": "prefix_" + "ghs_" + rep(36, "b"), "github-pat": "github_" + "pat_" + rep(30, "c"),
    "private-key": "-----BEGIN " + "RSA PRIVATE KEY-----", "slack-token": "xox" + "b-" + rep(20, "1"), "google-api-key": "AI" + "za" + rep(35, "d"),
    jwt: b64('{"alg":"HS256"}') + "." + b64('{"a":1}') + "." + rep(43, "s"), "jwt-space-header": b64(' {"alg":"HS256","typ":"JWT"}') + "." + b64("{}") + "." + rep(43, "t"),
    "anthropic-key": "sk-" + "ant-" + rep(30, "e"), "openai-key": "s" + "k-" + rep(30, "f"), "openai-key-after-word": "prefix" + "sk-" + "proj-" + rep(30, "u"), "sk-admin": "sk-" + "admin-" + rep(30, "a"),
    "aws-secret-key": "aws_secret_access_" + "key: " + rep(40, "w"), "aws-secret-key-longer": "secret_key=" + rep(45, "w"),
    "generic-credential": "pass" + "word = " + rep(14, "g"), "generic-token": "to" + "ken: " + rep(12, "v"), "generic-api-key": "api_" + "key=" + rep(16, "k"),
  };
  const allowed: Record<string, string> = {
    sha256: "a".repeat(64), "mixed sha256": "0123456789abcdef".repeat(4), uuid: "0b6f7a52-3c1d-4e5b-8a9f-1c2d3e4f5a6b", "model id": "gpt-5.1-codex-max", "dated model id": "claude-opus-4-5-20251101", "thread id": "thr_example123",
    ulid: "01ARZ3NDEKTSV4RRFFQ69G5FAV", "profile key": "standard", branch: "release/example-2026", "url label": "[badge token:" + "v".repeat(12) + "](https://github.com/example/repo)", "a.b.c": "a.b.c, no secret", "sha1 alone": "merge " + "0".repeat(40),
  };

  it("flags every class of the board checker, including the ones the Work Board guard misses", () => {
    for (const [name, text] of Object.entries(vectors)) expect(secretHits(text).length, name).toBeGreaterThan(0);
    expect(secretHits(vectors["github-token-after-underscore"]!)).toContain("github-token");
    expect(secretHits(vectors["jwt-space-header"]!)).toContain("jwt");
    expect(secretHits(vectors["sk-admin"]!)).toContain("openai-key");
    expect(secretHits(vectors["generic-credential"]!)).toContain("generic-credential");
    expect(secretHits(vectors["aws-secret-key-longer"]!)).toContain("aws-secret-key");
    // The checker fails an AWS key id next to a 40-character candidate anywhere in the record.
    const awsId = "AK" + "IA" + rep(16, "Q");
    expect(AWS_KEY_ID.test(awsId)).toBe(true);
    expect(awsPairHit([awsId, "x", rep(39, "h") + "="])).toBe(true);
    expect(awsPairHit([awsId, "short"])).toBe(false);
    expect(awsPairHit(["a".repeat(40)])).toBe(false);
    expect(isSafeText(awsId)).toBe(false);
  });

  it("lets structured digests and identifiers through", () => {
    for (const [name, text] of Object.entries(allowed)) { if (name === "url label") continue; expect(isSafeText(text), name).toBe(true); expect(safeText(text), name).toBe(text); }
    expect(awsPairHit(Object.values(allowed))).toBe(false);
  });

  it("withholds each vector from every exported free-text field and leaves the structured values alone", async () => {
    for (const [name, vector] of Object.entries(vectors)) {
      const f = fixture();
      await history(f);
      const text = `note ${vector}`;
      // The stored values bypass the write-time guard here (older or imported rows); the projection must still not let them out.
      f.db.prepare("UPDATE staffing_roles SET reason=?, lead_reason=?, planner_reason=?, agreed_reason=?").run(text, text, text, text);
      f.db.prepare("UPDATE staffing_launches SET fallback_reason=?, env_base_branch=?").run(text, vector);
      for (const [index, kind] of (["decision", "override", "retry", "match"] as const).entries())
        appendEvent(f.db, { taskId: f.task.id, roundId: f.db.prepare<[], { id: string }>("SELECT id FROM staffing_rounds LIMIT 1").get()!.id, role: "executor", kind, actor: "Work Board", data: { profile: "standard", how: kind === "decision" ? "lead_keep" : kind, reason: text, after: "unknown" } as never });
      appendEvent(f.db, { taskId: f.task.id, roundId: f.db.prepare<[], { id: string }>("SELECT id FROM staffing_rounds LIMIT 1").get()!.id, kind: "roles_declared", actor: LEAD, data: { roles: [{ role: "executor", reason: text }], acting: false } });
      appendEvent(f.db, { taskId: f.task.id, roundId: f.db.prepare<[], { id: string }>("SELECT id FROM staffing_rounds LIMIT 1").get()!.id, role: "executor", kind: "emergency_requested", actor: LEAD, data: { attemptId: "x", reason: text, selection: { kind: "profile", profileKey: "light" }, acting: false, previous: "unknown" } });
      appendEvent(f.db, { taskId: f.task.id, roundId: f.db.prepare<[], { id: string }>("SELECT id FROM staffing_rounds LIMIT 1").get()!.id, role: "executor", kind: "fallback", actor: "Spawn Gate", data: { attemptId: f.attempts().find((a) => a.state === "started")!.attempt_id, profile: null, reason: text, actual: { providerId: "provider-a", modelId: "model-a", effort: "high" } } });
      const out = exported(f);
      const blob = JSON.stringify(out);
      expect(blob, name).not.toContain(vector);
      for (const value of strings(out)) expect(secretHits(value), `${name}: ${value}`).toEqual([]);
      expect(strings(out).some((value) => AWS_KEY_ID.test(value)), name).toBe(false);
      expect(out.rounds[0]!.roles[0]!.reason, name).toBe(WITHHELD);
      expect(out.launches[0]!.fallbackReason, name).toBe(WITHHELD);
      expect(JSON.stringify(out.launches), name).not.toContain(vector);
      expect(out.launches.map((launch) => launch.identity.taskSha256).every((digest) => /^[a-f0-9]{64}$/.test(digest))).toBe(true);
      expect(archiveStaffingSchema.safeParse(out).success, name).toBe(true);
    }
  });

  it("refuses an authored text at write time with the class name and never echoes it", async () => {
    const f = fixture();
    await f.ready();
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Implementation" }] });
    for (const [name, vector] of Object.entries(vectors)) {
      const text = `see ${vector}`;
      for (const input of [
        { action: "declare", key: f.task.key, roles: [{ role: "qa", reason: text }] },
        { action: "propose", key: f.task.key, role: "executor", profile: "standard", reason: text, inputs: INPUTS },
        { action: "propose", key: f.task.key, role: "executor", profile: "strong", reason: "Hard", heavyReason: text, inputs: INPUTS },
        { action: "propose", key: f.task.key, role: "executor", profile: "standard", reason: "Fits", inputs: { ...INPUTS, environment: { kind: "worktree", baseBranch: vector } } },
        { action: "retry", key: f.task.key, role: "executor", reason: text },
        { action: "select_planner", key: f.task.key, plannerThreadId: PLANNER, reason: text },
        { action: "emergency", key: f.task.key, role: "executor", reason: text, profile: "light", inputs: INPUTS },
      ]) {
        const result = await f.act(LEAD, input);
        expect(result.refused, `${name} ${input.action}`).toBe(true);
        expect(result.text, name).not.toContain(vector);
      }
    }
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM staffing_events WHERE kind IN ('proposal','retry','planner_selected')").get()).toEqual({ n: 0 });
  });
});

describe("collisions and duplicates in an archive", () => {
  const base = (): ArchiveStaffing => ({
    rounds: [{ id: "r1", number: 1, state: "closed", planVersion: null, declaredBy: "thr_lead", acting: false, plannerThread: null, createdAt: "2026-01-01T00:00:00.000Z",
      roles: [{ role: "executor", state: "started", reason: "Work", leadProposal: null, plannerProposal: null, agreed: null }] }],
    events: [{ roundId: "r1", role: "executor", kind: "started", actor: "Spawn Gate", createdAt: "2026-01-01T00:00:00.000Z",
      data: { attemptId: "a1", kind: "emergency", profile: null, threadId: "thr_child", actual: { providerId: "p", modelId: "m", effort: "high", tier: null }, catalogRevision: "c".repeat(64), fallbackReason: null, attachment: "confirmed" } }],
    launches: [{ attemptId: "a1", roundId: "r1", role: "executor", kind: "emergency", profileKey: null, threadId: "thr_child", tier: null, providerId: "p", modelId: "m", effort: "high", catalogRevision: null, fallbackReason: null, attachment: "confirmed",
      identity: { environment: null, taskSha256: "a".repeat(64), briefSha256: null }, createdAt: "2026-01-01T00:00:00.000Z" }],
    outcomes: [{ attemptId: "a1", version: 1, createdAt: "2026-01-01T00:00:00.000Z", data: { role: "executor", profileKey: null, threadId: "thr_child", actual: { providerId: "p", modelId: "m", effort: "high", tier: null }, observedAt: "2026-01-01T00:00:00.000Z", cost: { unavailable: true }, reviewRounds: { value: 0, scope: "card" }, defects: { unavailable: true }, sources: [] } }],
  });

  it("accepts a started manual role with no agreement", () => {
    expect(staffingRecordProblem(base())).toBeUndefined();
    expect(() => archiveStaffingSchema.parse(base())).not.toThrow();
  });

  it("refuses duplicate roles in a round, duplicate (attempt, version) outcomes, and an agreed role without an agreement", () => {
    const duplicateRole = base();
    duplicateRole.rounds[0]!.roles.push({ ...duplicateRole.rounds[0]!.roles[0]! });
    expect(staffingRecordProblem(duplicateRole)).toMatch(/lists a role twice/);
    const duplicateOutcome = base();
    duplicateOutcome.outcomes.push({ ...duplicateOutcome.outcomes[0]! });
    expect(staffingRecordProblem(duplicateOutcome)).toMatch(/repeat attempt a1 version 1/);
    const agreed = base();
    agreed.rounds[0]!.roles[0]!.state = "agreed";
    expect(staffingRecordProblem(agreed)).toMatch(/no agreement/);
    const unstarted = base();
    unstarted.launches = [];
    expect(staffingRecordProblem(unstarted)).toMatch(/without exactly one launch/);
  });

  it("refuses the same round id or confirmed attempt id on two cards of one archive, naming both", () => {
    const one = { task: { id: "T1", key: "EXA-1" }, staffing: base() };
    const distinct = base();
    distinct.rounds[0]!.id = "r2"; distinct.events[0]!.roundId = "r2"; distinct.launches[0]!.roundId = "r2"; distinct.launches[0]!.attemptId = "a2";
    (distinct.events[0]!.data as { attemptId: string }).attemptId = "a2"; distinct.outcomes[0]!.attemptId = "a2";
    expect(() => assertStaffingArchive([one, { task: { id: "T2", key: "EXA-2" }, staffing: distinct }])).not.toThrow();
    const other = base();
    other.rounds[0]!.id = "r2"; other.events = []; other.launches[0]!.roundId = "r2";
    expect(() => assertStaffingArchive([one, { task: { id: "T2", key: "EXA-2" }, staffing: other }])).toThrow(/attempt id a1 appears on EXA-1 and on EXA-2/);
    const sameRound = base();
    sameRound.launches = []; sameRound.rounds[0]!.roles[0]!.state = "withdrawn"; sameRound.events = []; sameRound.outcomes = [];
    expect(() => assertStaffingArchive([one, { task: { id: "T2", key: "EXA-2" }, staffing: sameRound }])).toThrow(/round id r1 appears on EXA-1 and on EXA-2/);
  });

  it("refuses an id that already belongs to another card here, before any write, and leaves a card with local history alone", async () => {
    const f = fixture();
    await history(f);
    const local = exported(f);
    const other = f.card("Other", "todo");
    expect(() => assertNoLocalStaffingCollision(f.db, [{ task: { id: other.id, key: "EXA-9" }, staffing: local }])).toThrow(/round .* already exists on another card in this store/);
    const attemptOnly = structuredClone(local);
    for (const round of attemptOnly.rounds) round.id = `new-${round.id}`;
    attemptOnly.events = attemptOnly.events.map((event) => ({ ...event, roundId: `new-${event.roundId}` }));
    attemptOnly.launches = attemptOnly.launches.map((launch) => ({ ...launch, roundId: `new-${launch.roundId}` }));
    expect(() => assertNoLocalStaffingCollision(f.db, [{ task: { id: other.id, key: "EXA-9" }, staffing: attemptOnly }])).toThrow(/attempt .* already exists on another card in this store/);
    // The card that owns the history keeps it: it is skipped, not refused, and nothing changes.
    expect(() => assertNoLocalStaffingCollision(f.db, [{ task: { id: f.task.id, key: "EXA-1" }, staffing: local }])).not.toThrow();
    expect(restoreStaffing(f.db, f.task.id, local)).toBe(false);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM staffing_rounds").get()).toEqual({ n: local.rounds.length });
  });
});
