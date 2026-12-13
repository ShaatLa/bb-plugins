import { createHash } from "node:crypto";
import { z } from "zod";
import type { EventData, EventKind } from "./events";
import { EVENT_KINDS, outcomeEventKind } from "./events";
import { normalizeQuota } from "./quota";
import { AWS_KEY_ID, awsPairHit, isSafeText, safeText } from "./secret-scan";
import { roleChoice, type Database, type RoleRow } from "./store";
import { staffingPair } from "../shared/staffing-pair";
import { staffingHoldV2 } from "../shared/staffing-v2";

/**
 * v38: a card's staffing history, as an explicit projection. Nothing here is a copy of a stored record: export builds each object below from named fields,
 * every object is closed, and a text that came from a peer or an error (a message, a detail) is replaced by a fixed code. Attempts, claims, notices,
 * dedup rows, revisions, scope counters and the project switch stay local, and so does every builder input; the archive keeps only the SHA-256 of the task
 * and the brief and the kind and base branch of the environment, with each confirmed launch. An imported record is history: it never queues a session.
 * There is no cap on how many rounds, events, launches or outcomes a card can have, only per-payload bounds.
 */
export const STAFFING_ARCHIVE_VERSION = 38;
export const STAFFING_V2_ARCHIVE_VERSION = 39;
/** v41: a role may have several confirmed launches joined by `successor_requested` events (a session replaced by a logged successor). Older versions keep one launch per role. */
export const STAFFING_SUCCESSOR_ARCHIVE_VERSION = 41;

const id = z.string().min(1).max(200);
const iso = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/);
const key = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const thread = z.string().regex(/^thr_[A-Za-z0-9_-]{1,120}$/);
const actor = z.union([thread, z.literal("Work Board"), z.literal("Spawn Gate")]);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const num = z.number().finite();
const role = z.enum(["executor", "designer", "qa"]);
const kind = z.enum(["automatic", "emergency"]);
const attachment = z.enum(["pending", "confirmed", "unconfirmed"]);
const tuple = {
  providerId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,99}$/),
  modelId: z.string().min(1).max(300).regex(/^\S+$/),
  effort: z.string().regex(/^[a-z0-9_-]{1,32}$/),
};
const actual = z.object({ ...tuple, tier: key.nullable() }).strict();

export const REASON_MAX = 2000;
export const HEAVY_PREFIX = " Heavy profile: ";
export const PROPOSAL_REASON_MAX = REASON_MAX + HEAVY_PREFIX.length + REASON_MAX;
const reason = z.string().max(REASON_MAX);
const proposalReason = z.string().max(PROPOSAL_REASON_MAX);

export const REFUSAL_CODES = ["unsupported", "stale_claim", "profile_unavailable", "profile_invalid", "gate_refused", "no_valid_equivalent", "spawn_gate_unavailable"] as const;
export const HOLD_CODES = ["above_default_reason_required", "spawn_gate_unavailable", "project_active_card_limit"] as const;
const PREVIOUS = [...REFUSAL_CODES, ...HOLD_CODES, "unknown", "refused", "reason_held", "offline_held", "cap_held", "catalog_unavailable", "catalog_invalid"] as const;
const ALL_HOLDS = [...HOLD_CODES, ...staffingHoldV2.options] as const;
const ALL_REFUSALS = [...REFUSAL_CODES, "invalid_selection"] as const;
const ALL_PREVIOUS = [...PREVIOUS, ...staffingHoldV2.options, "invalid_selection"] as const;
const previous = z.enum(ALL_PREVIOUS);

const quota = z.union([
  z.object({
    source: z.literal("tokenomos"), observedAt: iso,
    figures: z.object({
      accounts: z.array(z.object({
        providerId: tuple.providerId, status: z.string().max(100), stale: z.boolean(),
        windows: z.array(z.object({ id: z.string().max(100), kind: z.string().max(100), usedPercent: num, elapsedShare: num.nullable(), pace: num.nullable(), forecastPercent: num.nullable(), room: z.boolean().nullable() }).strict()).max(6),
      }).strict()).max(8).optional(),
      paceUnavailable: z.literal(true).optional(), heavyShare: num.nullable().optional(), heavyTarget: num.nullable().optional(), heavyUnavailable: z.literal(true).optional(),
    }).strict(),
  }).strict(),
  z.object({ unavailable: z.literal(true), observedAt: iso }).strict(),
]);
const proposalFields = z.object({ reason: proposalReason, by: thread, at: iso, catalogRevision: z.string().max(200).nullable(), quota: quota.nullable() }).strict();
const proposal = z.union([z.object({ profileKey: key, ...proposalFields.shape }).strict(), z.object({ pair: staffingPair, ...proposalFields.shape }).strict()]);
const agreementFields = z.object({ how: z.enum(["match", "lead_accept", "lead_keep", "override"]), by: actor, at: iso, reason: reason.nullable() }).strict();
const archiveRole = z.object({
  role, state: z.enum(["waiting", "agreed", "started", "fulfilled", "withdrawn"]), reason,
  leadProposal: proposal.nullable(), plannerProposal: proposal.nullable(),
  agreed: z.union([z.object({ profileKey: key, ...agreementFields.shape }).strict(), z.object({ pair: staffingPair, ...agreementFields.shape }).strict()]).nullable(),
}).strict();
const archiveRound = z.object({
  id, number: z.number().int().min(1), state: z.enum(["open", "superseded", "closed"]), planVersion: z.number().int().min(1).nullable(),
  declaredBy: thread, acting: z.boolean(), plannerThread: thread.nullable(), createdAt: iso, roles: z.array(archiveRole).max(3), protocol: z.literal(2).optional(),
}).strict();

const identity = z.object({
  environment: z.union([z.object({ kind: z.literal("existing") }).strict(), z.object({ kind: z.literal("worktree"), baseBranch: z.string().max(1024).optional() }).strict()]).nullable(),
  taskSha256: sha256, briefSha256: sha256.nullable(),
}).strict();
const placement = z.object({ hostId: id.nullable(), environmentId: id.nullable(), familyKey: id.nullable() }).strict();
const launch = z.object({
  attemptId: id, roundId: id, role, kind, profileKey: key.nullable(), threadId: thread, tier: key.nullable(), ...tuple, catalogRevision: z.string().max(200).nullable(),
  fallbackReason: reason.nullable(), attachment, identity, createdAt: iso, placement: placement.optional(),
}).strict();

const cost = z.union([z.object({ usd: num.nullable(), partial: z.boolean() }).strict(), z.object({ unavailable: z.literal(true) }).strict()]);
const reviewRounds = z.object({ value: z.number().int().min(0), scope: z.literal("card") }).strict();
const selection = z.union([staffingPair.extend({ kind: z.literal("pair") }), z.object({ kind: z.literal("profile"), profileKey: key }).strict(), z.object({ kind: z.literal("explicit"), ...tuple }).strict()]);
const event = <K extends string, D extends z.ZodTypeAny>(k: K, data: D, scoped: boolean) =>
  z.object({ roundId: id, role: scoped ? role : z.null(), kind: z.literal(k), actor, data, createdAt: iso }).strict();
const proposalSide = z.enum(["lead", "planner"]);
const selectionEvent = <T extends z.ZodRawShape>(shape: T) => z.union([
  z.object({ profile: key, ...shape }).strict(), z.object({ pair: staffingPair, ...shape }).strict(),
]);
export const archiveEvent = z.discriminatedUnion("kind", [
  event("roles_declared", z.object({ roles: z.array(z.object({ role, reason }).strict()).max(3), acting: z.boolean() }).strict(), false),
  event("planner_selected", z.object({ plannerThreadId: thread, reason }).strict(), false),
  event("proposal", z.union([z.object({ side: proposalSide, profile: key, reason: proposalReason, heavy: z.boolean(), catalogRevision: z.string().max(200), quota }).strict(), z.object({ side: proposalSide, pair: staffingPair, reason: proposalReason, catalogRevision: z.string().max(200), quota }).strict()]), true),
  event("mismatch", z.union([z.object({ lead: key, planner: key }).strict(), z.object({ lead: staffingPair, planner: staffingPair }).strict()]), true),
  event("match", selectionEvent({ how: z.literal("match"), reason: reason.nullable() }), true),
  event("decision", selectionEvent({ how: z.enum(["lead_accept", "lead_keep"]), reason: reason.nullable() }), true),
  event("override", selectionEvent({ how: z.literal("override"), reason: reason.nullable() }), true),
  event("retry", z.object({ reason, after: previous }).strict(), true),
  event("hold", z.object({ code: z.enum(ALL_HOLDS) }).strict(), true),
  event("refusal", z.object({ kind: kind.optional(), code: z.enum(ALL_REFUSALS) }).strict(), true),
  event("emergency_requested", z.object({ reason, selection, acting: z.boolean(), previous: z.enum([...ALL_PREVIOUS, "fast_path"]) }).strict(), true),
  event("successor_requested", z.object({ attemptId: id, previousAttemptId: id, previousThreadId: thread, reason }).strict(), true),
  event("unknown", z.object({ kind }).strict(), true),
  event("started", z.object({ attemptId: id, kind, profile: key.nullable(), threadId: thread, actual, catalogRevision: z.string().max(200).nullable(), fallbackReason: reason.nullable(), attachment }).strict(), true),
  event("fallback", z.object({ attemptId: id, profile: key.nullable(), reason, actual }).strict(), true),
  event("attachment", z.object({ attemptId: id, attachment }).strict(), true),
  event("fulfilled_elsewhere", z.object({}).strict(), true),
  event("superseded", z.object({ cause: z.literal("scope_change") }).strict(), false),
  event("outcome", z.object({ attemptId: id, version: z.literal(1), cost, reviewRounds }).strict(), true),
  event("outcome_update", z.object({ attemptId: id, version: z.number().int().min(2), cost, reviewRounds }).strict(), true),
]);
const outcome = z.object({
  attemptId: id, version: z.number().int().min(1), createdAt: iso,
  data: z.object({
    role, profileKey: key.nullable(), threadId: thread, actual, observedAt: iso, cost, reviewRounds, defects: z.object({ unavailable: z.literal(true) }).strict(),
    sources: z.array(z.enum(["tokenomos costs.sum", "work-board plan reviews"])).max(4),
  }).strict(),
}).strict();

export const archiveStaffingSchema = z.object({ rounds: z.array(archiveRound), events: z.array(archiveEvent), launches: z.array(launch), outcomes: z.array(outcome) }).strict();
export type ArchiveStaffing = z.infer<typeof archiveStaffingSchema>;

// --- Cross-record rules (r2 R1 to R7, plus the duplicate rules) ---

/** A problem with how one card's records refer to each other, else undefined. Pure: no stored data is consulted. */
export function staffingRecordProblem(staffing: ArchiveStaffing): string | undefined {
  const rounds = new Map(staffing.rounds.map((round) => [round.id, round] as const));
  if (rounds.size !== staffing.rounds.length) return "Staffing rounds repeat an id";
  if (new Set(staffing.rounds.map((round) => round.number)).size !== staffing.rounds.length) return "Staffing rounds repeat a number";
  for (const round of staffing.rounds) {
    if (new Set(round.roles.map((entry) => entry.role)).size !== round.roles.length) return `Round ${round.number} lists a role twice`;
    for (const entry of round.roles) {
      if (entry.state === "agreed" && entry.agreed === null) return `Round ${round.number} has an agreed ${entry.role} role with no agreement`;
      for (const choice of [entry.leadProposal, entry.plannerProposal, entry.agreed]) {
        if (choice && ("pair" in choice) !== (round.protocol === 2)) return "A staffing selection does not match its round protocol";
      }
    }
  }
  for (const item of staffing.events) {
    const round = item.roundId === null ? undefined : rounds.get(item.roundId);
    if (!round) return "A staffing event refers to a round the card does not have";
    if (item.role !== null && !round.roles.some((entry) => entry.role === item.role)) return "A staffing event names a role its round does not have";
    switch (item.kind) {
      case "proposal": case "match": case "decision": case "override":
        if (("pair" in item.data) !== (round.protocol === 2)) return "A staffing event has a selection from another protocol";
        break;
      case "mismatch":
        if ((typeof item.data.lead !== "string") !== (round.protocol === 2)) return "A staffing mismatch has selections from another protocol";
        break;
      case "emergency_requested":
        if (item.data.selection.kind === (round.protocol === 2 ? "profile" : "pair")) return "A staffing emergency uses a selection from another protocol";
        if (round.protocol !== 2 && item.data.previous !== "fast_path" && !PREVIOUS.some(code => code === item.data.previous)) return "A v1 staffing emergency uses a v2 hold code";
        break;
      case "hold":
        if (round.protocol !== 2 && !HOLD_CODES.some(code => code === item.data.code)) return "A v1 staffing hold uses a v2 code";
        break;
      case "refusal":
        if (round.protocol !== 2 && item.data.code === "invalid_selection") return "A v1 staffing refusal uses a v2 code";
        break;
      case "retry":
        if (round.protocol !== 2 && !PREVIOUS.some(code => code === item.data.after)) return "A v1 staffing retry uses a v2 code";
        break;
      case "started":
        if (round.protocol !== 2 && item.data.catalogRevision === null) return "A v1 staffing event needs a catalog revision";
        if (round.protocol === 2 && (item.data.profile !== null || item.data.fallbackReason !== null)) return "A v2 staffing event cannot name a profile or legacy fallback";
        break;
    }
  }
  const launches = new Map(staffing.launches.map((entry) => [entry.attemptId, entry] as const));
  if (launches.size !== staffing.launches.length) return "Staffing launches repeat an attempt id";
  for (const entry of staffing.launches) {
    const round = rounds.get(entry.roundId);
    const owner = round?.roles.find((candidate) => candidate.role === entry.role);
    if (!round || !owner) return "A staffing launch does not fit its rounds";
    if (Boolean(entry.placement) !== (round.protocol === 2)) return "A staffing launch does not match its round protocol";
    if (entry.placement && ((entry.catalogRevision === null) !== (entry.placement.familyKey === null) ||
        entry.profileKey !== null || entry.tier === null || entry.fallbackReason !== null ||
        (entry.kind === "automatic" && entry.catalogRevision === null))) return "A v2 staffing launch has inconsistent selection evidence";
    if (owner.state !== "started") return "A staffing launch belongs to a role that did not start";
  }
  const links = staffing.events.filter((item): item is Extract<typeof item, { kind: "successor_requested" }> => item.kind === "successor_requested");
  for (const round of staffing.rounds)
    for (const entry of round.roles) {
      if (entry.state !== "started") continue;
      const own = staffing.launches.filter((candidate) => candidate.roundId === round.id && candidate.role === entry.role);
      const mine = links.filter((item) => item.roundId === round.id && item.role === entry.role);
      if (mine.length === 0) {
        if (own.length !== 1) return `Round ${round.number} has a started ${entry.role} role without exactly one launch`;
        continue;
      }
      // Several launches of one role are one chain: each successor names one predecessor, each launch has at most one successor, and one launch starts it.
      const next = new Map<string, string>(), successors = new Set<string>();
      for (const { data } of mine) {
        const successor = launches.get(data.attemptId), previous = launches.get(data.previousAttemptId);
        if (!successor || !previous) return "A staffing successor link refers to an attempt that is not a confirmed launch of the card";
        if (successor === previous) return "A staffing successor link names one launch twice";
        if (successor.roundId !== round.id || previous.roundId !== round.id || successor.role !== entry.role || previous.role !== entry.role) return "A staffing successor link joins launches of another round or role";
        if (previous.threadId !== data.previousThreadId) return "A staffing successor link names a session other than the one its previous launch started";
        if (successors.has(data.attemptId)) return "A staffing launch has more than one predecessor";
        if (next.has(data.previousAttemptId)) return "A staffing launch has more than one successor";
        successors.add(data.attemptId);
        next.set(data.previousAttemptId, data.attemptId);
      }
      const roots = own.filter((candidate) => !successors.has(candidate.attemptId));
      let walked = 0;
      for (let at: string | undefined = roots[0]?.attemptId; at !== undefined && walked <= own.length; at = next.get(at)) walked++;
      if (roots.length !== 1 || walked !== own.length) return `Round ${round.number} has a ${entry.role} role whose launches are not joined into one chain`;
    }
  for (const item of links) {
    const owner = rounds.get(item.roundId)?.roles.find((candidate) => candidate.role === item.role);
    if (owner?.state !== "started") return "A staffing successor link belongs to a role that did not start";
  }
  const seen = new Set<string>();
  for (const entry of staffing.outcomes) {
    if (!launches.has(entry.attemptId)) return "A staffing outcome refers to a launch the card does not have";
    const versionKey = `${entry.attemptId}#${entry.version}`;
    if (seen.has(versionKey)) return `Staffing outcomes repeat attempt ${entry.attemptId} version ${entry.version}`;
    seen.add(versionKey);
  }
  for (const item of staffing.events) {
    const attempt = "attemptId" in item.data ? (item.data as { attemptId: string }).attemptId : undefined;
    if (attempt !== undefined && !launches.has(attempt)) return "A staffing event refers to an attempt that is not a confirmed launch of the card";
  }
  return undefined;
}

type Record38 = { task: { id: string; key?: string }; staffing?: ArchiveStaffing | undefined };

/** Collisions inside one archive, before anything is written: the same round id or the same confirmed attempt id on two cards (or twice on one). */
export function assertStaffingArchive(records: readonly Record38[]): void {
  const rounds = new Map<string, string>(), attempts = new Map<string, string>();
  for (const record of records) {
    const label = record.task.key ?? record.task.id;
    for (const [map, ids, what] of [[rounds, record.staffing?.rounds.map((round) => round.id) ?? [], "round"], [attempts, record.staffing?.launches.map((launch) => launch.attemptId) ?? [], "attempt"]] as const)
      for (const value of ids) {
        const first = map.get(value);
        if (first !== undefined) throw new Error(`Staffing ${what} id ${value} appears on ${first} and on ${label}: ids must be unique across the archive. Fix the archive, or remove the history of one card.`);
        map.set(value, label);
      }
  }
}

/** Collisions with this store: a round or confirmed attempt id the archive carries that already belongs to another card here. Run before the first write. */
export function assertNoLocalStaffingCollision(db: Database, records: readonly Record38[]): void {
  const round = db.prepare<[string], { task_id: string }>("SELECT task_id FROM staffing_rounds WHERE id=?");
  const launchOwner = db.prepare<[string], { task_id: string }>("SELECT task_id FROM staffing_launches WHERE attempt_id=?");
  const attemptOwner = db.prepare<[string], { task_id: string }>("SELECT task_id FROM staffing_attempts WHERE attempt_id=?");
  const hasLocal = db.prepare<[string], { x: number }>("SELECT 1 AS x FROM staffing_rounds WHERE task_id=? LIMIT 1");
  for (const record of records) {
    // A card that already has local staffing records keeps them untouched and imports nothing of this section.
    if (!record.staffing || hasLocal.get(record.task.id)) continue;
    const label = record.task.key ?? record.task.id;
    for (const entry of record.staffing.rounds) {
      const owner = round.get(entry.id);
      if (owner) throw new Error(`Staffing history of ${label} cannot be imported: round ${entry.id} already exists on another card in this store (${owner.task_id}). Nothing was imported; remove that card's staffing history or fix the archive.`);
    }
    for (const entry of record.staffing.launches) {
      const owner = launchOwner.get(entry.attemptId) ?? attemptOwner.get(entry.attemptId);
      if (owner) throw new Error(`Staffing history of ${label} cannot be imported: attempt ${entry.attemptId} already exists on another card in this store (${owner.task_id}). Nothing was imported; remove that card's staffing history or fix the archive.`);
    }
  }
}

// --- Projection: stored rows to archive records. Total for every known kind; each kind is an entry, so a new kind without one does not compile. ---

const cut = (value: unknown, max: number): string => safeText(typeof value === "string" ? value : "").slice(0, max);
const orNull = (value: unknown, max: number): string | null => (typeof value === "string" ? cut(value, max) : null);
const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(value as T) ? (value as T) : fallback);
const how = (value: unknown) => pick(value, ["match", "lead_accept", "lead_keep", "override"] as const, "lead_keep");
const obj = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const tierOf = (value: unknown) => (typeof value === "string" && key.safeParse(value).success ? value : null);
const actualOf = (value: unknown) => { const a = obj(value); return { providerId: String(a.providerId ?? ""), modelId: String(a.modelId ?? ""), effort: String(a.effort ?? ""), tier: tierOf(a.tier) }; };
const costOf = (value: unknown) => {
  const c = obj(value);
  return typeof c.usd === "number" || c.usd === null ? { usd: typeof c.usd === "number" && Number.isFinite(c.usd) ? c.usd : null, partial: c.partial === true } : { unavailable: true as const };
};
const roundsOf = (value: unknown) => ({ value: Math.max(0, Math.trunc(Number(obj(value).value) || 0)), scope: "card" as const });
const selectionOf = (value: unknown) => {
  const s = obj(value);
  if (s.kind === "pair") return { kind: "pair" as const, ...staffingPair.parse({ strength: s.strength, effort: s.effort }) };
  return s.kind === "explicit" ? { kind: "explicit" as const, providerId: String(s.providerId ?? ""), modelId: String(s.modelId ?? ""), effort: String(s.effort ?? "") } : { kind: "profile" as const, profileKey: String(s.profileKey ?? "") };
};
const NOW = () => new Date().toISOString();

type Projection<K extends EventKind> = ((data: EventData[K]) => unknown) | "local";
/** The cap hold is historical, as a bare code; every other hold carries its code only. A claim is routing and stays local. */
export const PROJECTIONS: { [K in EventKind]: Projection<K> } = {
  roles_declared: (d) => ({ roles: d.roles.slice(0, 3).map((entry) => ({ role: entry.role, reason: cut(entry.reason, REASON_MAX) })), acting: d.acting === true }),
  planner_selected: (d) => ({ plannerThreadId: d.plannerThreadId, reason: cut(d.reason, REASON_MAX) }),
  proposal: (d) => ({ side: d.side, ...("pair" in d ? { pair: d.pair } : { profile: d.profile }), reason: cut(d.reason, PROPOSAL_REASON_MAX), ...("pair" in d ? {} : { heavy: d.heavy === true }), catalogRevision: cut(d.catalogRevision, 200), quota: normalizeQuota(d.quota, NOW()) }),
  mismatch: (d) => ({ lead: d.lead, planner: d.planner }),
  match: (d) => ({ ...("pair" in d ? { pair: d.pair } : { profile: d.profile }), how: "match" as const, reason: orNull(d.reason, REASON_MAX) }),
  decision: (d) => ({ ...("pair" in d ? { pair: d.pair } : { profile: d.profile }), how: pick(d.how, ["lead_accept", "lead_keep"] as const, "lead_keep"), reason: orNull(d.reason, REASON_MAX) }),
  override: (d) => ({ ...("pair" in d ? { pair: d.pair } : { profile: d.profile }), how: "override" as const, reason: orNull(d.reason, REASON_MAX) }),
  retry: (d) => ({ reason: cut(d.reason, REASON_MAX), after: pick(d.after, ALL_PREVIOUS, "unknown") }),
  claim: "local",
  hold: (d) => ({ code: pick(d.code, ALL_HOLDS, "spawn_gate_unavailable") }),
  refusal: (d) => ({ ...(d.kind === "automatic" || d.kind === "emergency" ? { kind: d.kind } : {}), code: pick(d.code, ALL_REFUSALS, "gate_refused") }),
  emergency_requested: (d) => ({ reason: cut(d.reason, REASON_MAX), selection: selectionOf(d.selection), acting: d.acting === true, previous: pick(d.previous, [...ALL_PREVIOUS, "fast_path"] as const, "unknown") }),
  successor_requested: (d) => ({ attemptId: d.attemptId, previousAttemptId: d.previousAttemptId, previousThreadId: d.previousThreadId, reason: cut(d.reason, REASON_MAX) }),
  unknown: (d) => ({ kind: pick(d.kind, ["automatic", "emergency"] as const, "automatic") }),
  started: (d) => ({ attemptId: d.attemptId, kind: pick(d.kind, ["automatic", "emergency"] as const, "automatic"), profile: d.profile, threadId: d.threadId, actual: actualOf(d.actual), catalogRevision: orNull(d.catalogRevision, 200), fallbackReason: orNull(d.fallbackReason, REASON_MAX), attachment: pick(d.attachment, ["pending", "confirmed", "unconfirmed"] as const, "pending") }),
  fallback: (d) => ({ attemptId: d.attemptId, profile: d.profile, reason: cut(d.reason, REASON_MAX), actual: actualOf(d.actual) }),
  attachment: (d) => ({ attemptId: d.attemptId, attachment: pick(d.attachment, ["pending", "confirmed", "unconfirmed"] as const, "pending") }),
  fulfilled_elsewhere: () => ({}),
  fulfillment_reopened: "local",
  fulfilled_retry_requested: "local",
  superseded: () => ({ cause: "scope_change" as const }),
  outcome: (d) => ({ attemptId: d.attemptId, version: 1 as const, cost: costOf(d.cost), reviewRounds: roundsOf(d.reviewRounds) }),
  outcome_update: (d) => ({ attemptId: d.attemptId, version: Math.max(2, Math.trunc(Number(d.version) || 2)), cost: costOf(d.cost), reviewRounds: roundsOf(d.reviewRounds) }),
};

/** One outcome entry as stored, projected: the same total rules, with no error text and the defects reason as a flag. */
export function projectOutcome(data: unknown) {
  const d = obj(data);
  return {
    role: d.role, profileKey: typeof d.profileKey === "string" ? d.profileKey : null, threadId: d.threadId, actual: actualOf(d.actual), observedAt: typeof d.observedAt === "string" ? d.observedAt : NOW(),
    cost: costOf(d.cost), reviewRounds: roundsOf(d.reviewRounds), defects: { unavailable: true as const },
    sources: (Array.isArray(d.sources) ? d.sources : []).filter((source): source is "tokenomos costs.sum" | "work-board plan reviews" => source === "tokenomos costs.sum" || source === "work-board plan reviews").slice(0, 4),
  };
}

/** The vocabulary the live code writes, for a test to walk: each event kind and whether it is exported. */
export const exportedKinds = (): { kind: EventKind; exported: boolean }[] => EVENT_KINDS.map((kind) => ({ kind, exported: PROJECTIONS[kind] !== "local" }));
export { outcomeEventKind };

const parse = <T>(text: string | null): T | null => (text === null ? null : (JSON.parse(text) as T));
type Row = Record<string, any>;
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
/** The launch identity as it is stored when Spawn Gate confirms the child: digests and the kind and base branch of the environment, never the inputs. */
export function launchIdentity(inputs: { task: string; brief?: string; environment?: { kind: string; baseBranch?: string } }) {
  const base = inputs.environment?.kind === "worktree" ? inputs.environment.baseBranch : undefined;
  return {
    envKind: inputs.environment?.kind === "existing" || inputs.environment?.kind === "worktree" ? inputs.environment.kind : null,
    envBaseBranch: base !== undefined && cut(base, 1024) === base ? base : null,
    taskSha256: sha(inputs.task), briefSha256: inputs.brief === undefined ? null : sha(inputs.brief),
  };
}

/** Every card of the project that has staffing history, from one statement per table. */
export function captureStaffingProject(db: Database, projectId: string, taskId?: string): Map<string, ArchiveStaffing> {
  const by = <T extends Row>(rows: T[], keyOf: (row: T) => string) => {
    const map = new Map<string, T[]>();
    for (const row of rows) map.set(keyOf(row), [...(map.get(keyOf(row)) ?? []), row]);
    return map;
  };
  const scoped = (table: string, order: string) => db.prepare<[string, string | null, string | null], Row>(`SELECT x.* FROM ${table} x JOIN tasks t ON t.id=x.task_id WHERE t.project_id=? AND (? IS NULL OR t.id=?) ORDER BY ${order}`).all(projectId, taskId ?? null, taskId ?? null);
  const rounds = scoped("staffing_rounds", "x.task_id, x.number");
  if (!rounds.length) return new Map();
  const roles = by(db.prepare<[string, string | null, string | null], Row>("SELECT ro.* FROM staffing_roles ro JOIN staffing_rounds r ON r.id=ro.round_id JOIN tasks t ON t.id=r.task_id WHERE t.project_id=? AND (? IS NULL OR t.id=?) ORDER BY ro.round_id, ro.role").all(projectId, taskId ?? null, taskId ?? null), (row) => row.round_id);
  const events = by(scoped("staffing_events", "x.seq"), (row) => row.task_id);
  const launches = by(scoped("staffing_launches", "x.created_at, x.attempt_id"), (row) => row.task_id);
  const outcomes = by(scoped("staffing_outcomes", "x.attempt_id, x.version"), (row) => row.task_id);
  const side = (row: Row, name: "lead" | "planner") => {
    const choice = roleChoice(row as RoleRow, name);
    return choice === null ? null : { ...(typeof choice === "string" ? { profileKey: choice } : { pair: choice }), reason: cut(row[`${name}_reason`], PROPOSAL_REASON_MAX), by: row[`${name}_by`], at: row[`${name}_at`], catalogRevision: row[`${name}_catalog`] === null ? null : cut(row[`${name}_catalog`], 200), quota: normalizeQuota(parse(row[`${name}_quota`]), NOW()) };
  };
  const result = new Map<string, ArchiveStaffing>();
  for (const [taskId, taskRounds] of by(rounds, (row) => row.task_id)) {
    const launched = new Set((launches.get(taskId) ?? []).map((row) => row.attempt_id));
    const projected = (events.get(taskId) ?? []).flatMap((stored) => {
      const kindOf = stored.kind as EventKind;
      if (!EVENT_KINDS.includes(kindOf)) throw new Error(`The staffing log of ${taskId} holds an event of kind ${String(stored.kind)}, which the v38 archive does not know; it needs a new archive version.`);
      const projection = PROJECTIONS[kindOf] as Projection<EventKind>;
      if (projection === "local") return [];
      const raw = JSON.parse(stored.data) as EventData[EventKind];
      // A successor request is history only once both launches are confirmed: one that never started anything has nothing to join.
      if (kindOf === "successor_requested" && !(launched.has((raw as EventData["successor_requested"]).attemptId) && launched.has((raw as EventData["successor_requested"]).previousAttemptId))) return [];
      // Protocol cutover has no equivalent event in a v38 history.
      if (kindOf === "superseded" && (raw as EventData["superseded"]).cause === "protocol_switch") return [];
      // The cap hold is a retry state of a live attempt: only its code is history, and a hold of an attempt that did not start has no attempt id.
      return [{ roundId: stored.round_id, role: ["roles_declared", "planner_selected", "superseded"].includes(kindOf) ? null : stored.role, kind: kindOf, actor: stored.actor, data: projection(raw), createdAt: stored.created_at }];
    });
    result.set(taskId, archiveStaffingSchema.parse({
      rounds: taskRounds.map((round) => ({
        id: round.id, number: round.number, state: round.state, planVersion: round.plan_version, declaredBy: round.declared_by, acting: round.acting === 1, plannerThread: round.planner_thread, createdAt: round.created_at,
        ...(round.protocol === 2 ? { protocol: 2 } : {}),
        roles: (roles.get(round.id) ?? []).map((row) => ({
          role: row.role, state: row.state, reason: cut(row.reason, REASON_MAX), leadProposal: side(row, "lead"), plannerProposal: side(row, "planner"),
          agreed: row.agreed_profile === null && row.agreed_pair === null ? null : { ...(row.agreed_pair === null ? { profileKey: row.agreed_profile } : { pair: staffingPair.parse(JSON.parse(row.agreed_pair)) }), how: how(row.agreed_how), by: row.agreed_by, at: row.agreed_at, reason: orNull(row.agreed_reason, REASON_MAX) },
        })),
      })),
      events: projected,
      launches: (launches.get(taskId) ?? []).map((row) => {
        if (row.task_sha256 === null || row.task_sha256 === undefined) throw new Error(`The launch ${row.attempt_id} has no stored identity, so it cannot be exported.`);
        return {
          attemptId: row.attempt_id, roundId: row.round_id, role: row.role, kind: row.kind, profileKey: row.profile_key, threadId: row.thread_id, tier: tierOf(row.tier), providerId: row.provider_id, modelId: row.model_id,
          effort: row.effort, catalogRevision: row.catalog_revision === null ? null : cut(row.catalog_revision, 200), fallbackReason: orNull(row.fallback_reason, REASON_MAX), attachment: row.attachment,
          identity: { environment: row.env_kind === "existing" ? { kind: "existing" } : row.env_kind === "worktree" ? { kind: "worktree", ...(row.env_base_branch && isSafeText(row.env_base_branch) ? { baseBranch: String(row.env_base_branch).slice(0, 1024) } : {}) } : null, taskSha256: row.task_sha256, briefSha256: row.brief_sha256 },
          createdAt: row.created_at,
          ...(taskRounds.some((round) => round.id === row.round_id && round.protocol === 2)
            ? { placement: { hostId: row.host_id, environmentId: row.environment_id, familyKey: row.family_key } } : {}),
        };
      }),
      outcomes: (outcomes.get(taskId) ?? []).map((row) => ({ attemptId: row.attempt_id, version: row.version, createdAt: row.created_at, data: projectOutcome(JSON.parse(row.data)) })),
    }));
  }
  // The checker fails a whole record that holds an AWS key id beside a 40-character secret candidate: staffing text is withheld per string, so this cannot happen.
  for (const [taskId, staffing] of result) {
    const strings: string[] = [];
    JSON.stringify(staffing, (_k, value) => { if (typeof value === "string") strings.push(value); return value; });
    if (awsPairHit(strings) || strings.some((text) => AWS_KEY_ID.test(text))) throw new Error(`The staffing history of ${taskId} still matches the archive secret check after projection; nothing was exported.`);
  }
  return result;
}

/**
 * Writes the imported history as closed rounds: an open round or an agreed role becomes history that cannot queue a session, and a new local round is needed.
 * Launch identity is stored with the launch and re-exports unchanged; no builder input, claim or attempt is created. A card that already has local staffing
 * records keeps them untouched.
 */
export function restoreStaffing(db: Database, taskId: string, staffing: ArchiveStaffing): boolean {
  if (db.prepare<[string], { x: number }>("SELECT 1 AS x FROM staffing_rounds WHERE task_id=? LIMIT 1").get(taskId)) return false;
  const round = db.prepare("INSERT INTO staffing_rounds(id, task_id, number, state, revision, scope_epoch, plan_version, declared_by, acting, planner_thread, imported, created_at, protocol) VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?, ?, 1, ?, ?)");
  const role = db.prepare(`INSERT INTO staffing_roles(round_id, role, revision, state, reason, lead_profile, lead_reason, lead_by, lead_at, lead_quota, lead_catalog, planner_profile, planner_reason, planner_by, planner_at, planner_quota, planner_catalog,
    inputs, above_default_reason, agreed_profile, agreed_how, agreed_by, agreed_at, agreed_reason, lead_pair, planner_pair, agreed_pair) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const json = (value: unknown) => (value === null || value === undefined ? null : JSON.stringify(value));
  for (const item of staffing.rounds) {
    round.run(item.id, taskId, item.number, item.state === "open" ? "closed" : item.state, item.planVersion, item.declaredBy, item.acting ? 1 : 0, item.plannerThread, item.createdAt, item.protocol ?? 1);
    for (const r of item.roles) {
      const lead = r.leadProposal, planner = r.plannerProposal;
      role.run(item.id, r.role, r.state === "waiting" || r.state === "agreed" ? "withdrawn" : r.state, r.reason,
        lead && "profileKey" in lead ? lead.profileKey : null, lead?.reason ?? null, lead?.by ?? null, lead?.at ?? null, json(lead?.quota), lead?.catalogRevision ?? null,
        planner && "profileKey" in planner ? planner.profileKey : null, planner?.reason ?? null, planner?.by ?? null, planner?.at ?? null, json(planner?.quota), planner?.catalogRevision ?? null,
        r.agreed && "profileKey" in r.agreed ? r.agreed.profileKey : null, r.agreed?.how ?? null, r.agreed?.by ?? null, r.agreed?.at ?? null, r.agreed?.reason ?? null, json(lead && "pair" in lead ? lead.pair : null), json(planner && "pair" in planner ? planner.pair : null), json(r.agreed && "pair" in r.agreed ? r.agreed.pair : null));
    }
  }
  const event = db.prepare("INSERT INTO staffing_events(task_id, round_id, role, kind, actor, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (const e of staffing.events) event.run(taskId, e.roundId, e.role, e.kind, e.actor, JSON.stringify(e.data), e.createdAt);
  // An imported child is history on this machine: nothing here may fence a local round, so the fence is released at once.
  const launch = db.prepare("INSERT INTO staffing_launches(attempt_id, task_id, round_id, role, kind, profile_key, thread_id, tier, provider_id, model_id, effort, catalog_revision, fallback_reason, attachment, created_at, env_kind, env_base_branch, task_sha256, brief_sha256, fence_released_at, host_id, environment_id, family_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const l of staffing.launches)
    launch.run(l.attemptId, taskId, l.roundId, l.role, l.kind, l.profileKey, l.threadId, l.tier, l.providerId, l.modelId, l.effort, l.catalogRevision, l.fallbackReason, l.attachment, l.createdAt,
      l.identity.environment?.kind ?? null, l.identity.environment?.kind === "worktree" ? l.identity.environment.baseBranch ?? null : null, l.identity.taskSha256, l.identity.briefSha256, new Date().toISOString(), l.placement?.hostId ?? null, l.placement?.environmentId ?? null, l.placement?.familyKey ?? null);
  const outcomeInsert = db.prepare("INSERT INTO staffing_outcomes(attempt_id, task_id, version, data, created_at) VALUES (?, ?, ?, ?, ?)");
  for (const o of staffing.outcomes) outcomeInsert.run(o.attemptId, taskId, o.version, JSON.stringify(o.data), o.createdAt);
  return true;
}
