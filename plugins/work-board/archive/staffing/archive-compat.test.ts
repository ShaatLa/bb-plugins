import { describe, expect, it } from "vitest";
import { archiveEvent, archiveStaffingSchema, assertStaffingArchive, exportedKinds, outcomeEventKind, projectOutcome, PROJECTIONS, staffingRecordProblem, type ArchiveStaffing } from "./archive";
import { EVENT_KINDS } from "./events";
import { awsPairHit, AWS_KEY_ID, isSafeText, safeText, secretHits } from "./secret-scan";

const SENTINELS = { message: "Bearer SENTINEL_RPC_TOKEN host.example.invalid prompt-fragment" };
const LEAD = "thr_lead";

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

describe("historical manual start projections", () => {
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

  it("validates successor links as one chain with the recorded previous child", () => {
    const history = base();
    const launch = history.launches[0]!;
    for (const id of ["a2", "a3"]) history.launches.push({ ...launch, attemptId: id, threadId: `thr_${id}` });
    const link = (attemptId: string, previousAttemptId: string, previousThreadId: string) => ({ roundId: "r1", role: "executor" as const, kind: "successor_requested" as const, actor: "thr_lead", createdAt: "2026-01-01T00:00:00.000Z", data: { attemptId, previousAttemptId, previousThreadId, reason: "Continue" } });
    const first = link("a2", "a1", "thr_child"), second = link("a3", "a2", "thr_a2");
    history.events.push(first, second);
    expect(staffingRecordProblem(history)).toBeUndefined();
    const cases = [
      { links: [link("a2", "a1", "thr_wrong"), second], error: /session other/ },
      { links: [first, link("a2", "a3", "thr_a3")], error: /more than one predecessor/ },
      { links: [first, link("a3", "a1", "thr_child")], error: /more than one successor/ },
      { links: [first, second, link("a1", "a3", "thr_a3")], error: /not joined into one chain/ },
    ];
    for (const test of cases) {
      const corrupt = structuredClone(history);
      corrupt.events = [history.events[0]!, ...test.links];
      expect(staffingRecordProblem(corrupt)).toMatch(test.error);
    }
  });

  it("scrubs secrets from historical event reasons", () => {
    const secret = "ghp_" + "a".repeat(36);
    const samples = {
      roles_declared: { roles: [{ role: "executor", reason: secret }], acting: false },
      match: { profile: "standard", how: "match", reason: secret },
      retry: { reason: secret, after: "unknown" },
      emergency_requested: { reason: secret, selection: { kind: "profile", profileKey: "standard" }, acting: false, previous: "unknown" },
      override: { reason: secret, profile: "standard" },
      fallback: { reason: secret, attemptId: "a1", profile: "standard", actual: { providerId: "p", modelId: "m", effort: "high" } },
    };
    for (const [kind, data] of Object.entries(samples)) {
      const project = PROJECTIONS[kind as keyof typeof PROJECTIONS] as (value: unknown) => unknown;
      expect(JSON.stringify(project(data)), kind).not.toContain(secret);
      expect(JSON.stringify(project(data)), kind).toContain("withheld");
    }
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

});
