import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { releasedByClose } from "./store";

// The owner's one decision and the exact attempts it allows Work Board to close, as a single local record. The release carries only the SHA-256 pin of the canonical bytes of the
// production grant; the values themselves are registered once by the project's manager with the agent tool `work_board_register_close_grant` and stored in the existing
// `active_card_audit` table. A request names a row of the installed grant and adds nothing to it. Nothing here can replace, edit or extend a grant once installed.

/** SHA-256 over the canonical UTF-8 bytes of the approved production grant (see `canonicalGrant`). A grant that does not hash to this value is never installed or used. */
export const GRANT_PIN = "f33b80cb4568b985fecec709f0bc861495243a770a9c242886b4393b78f98cba";

export const GRANT_PATH = "operator close grant";
export const GRANT_KEY = "close-grant";
/** Spawn Gate's answers to the one-time install of its copy of the approval, each its own row; the first `installed` or `present` answer makes the grant ready and it never goes back. */
export const GRANT_PEER_KEY = "close-grant-sg";
/** A held answer that arrived after the grant was already confirmed: an audit event only, never read as state. */
export const GRANT_PEER_LATE_KEY = "close-grant-sg-late";

const ulid = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const inputPair = z.object({
  key: z.string().regex(/^[A-Z][A-Z0-9]{0,9}-[0-9]{1,9}$/),
  attemptId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
  reservationId: z.string().min(1).max(64),
  childThreadId: z.string().regex(/^thr_[a-z0-9]+$/),
}).strict();
/** What the manager gives: exactly three unique cards and attempts. */
export const grantInputSchema = z.object({ decisionId: ulid, decisionRevision: z.number().int().min(1).max(1_000_000), optionId: ulid, pairs: z.array(inputPair).length(3) }).strict()
  .superRefine((grant, ctx) => {
    if (new Set(grant.pairs.map((pair) => pair.key)).size !== 3) ctx.addIssue({ code: "custom", message: "each card key appears once" });
    if (new Set(grant.pairs.map((pair) => pair.attemptId)).size !== 3) ctx.addIssue({ code: "custom", message: "each attempt appears once" });
  });
export type GrantInput = z.infer<typeof grantInputSchema>;

/** Plain code-unit order, fixed key order, compact JSON: the same bytes whatever the input's order or whitespace. */
export function canonicalGrant(input: GrantInput): string {
  const pairs = [...input.pairs].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((pair) => ({ key: pair.key, attemptId: pair.attemptId, reservationId: pair.reservationId, childThreadId: pair.childThreadId }));
  return JSON.stringify({ decisionId: input.decisionId, decisionRevision: input.decisionRevision, optionId: input.optionId, pairs });
}
export const grantHash = (canonical: string) => createHash("sha256").update(canonical, "utf8").digest("hex");

/** A pair as Work Board stored it: the manager's four fields plus what Work Board derived from its own records at install. */
export const installedPairSchema = inputPair.extend({
  taskId: z.string(), workBoardProjectId: z.string(), bbProjectId: z.string(), parentThreadId: z.string(), role: z.string(),
  /** Whether Work Board has a staffing record with this attempt id (that record is then expected, `unknown`, beside the gate attempt). */
  staffing: z.boolean(),
}).strict();
export type ClosePair = z.infer<typeof installedPairSchema>;
/** What the owner-answer check does and does not prove, stored beside the grant it let in. */
export const RESIDUAL = "The check reads Work Board's stored author attribution (no agent markers, same revision and option); there is no cryptographic or host-attested proof that the owner answered; authority is bounded by the pinned grant and Anvil's readback.";
const recordSchema = z.object({ v: z.literal(1), canonical: z.string(), hash: z.string(), installedBy: z.string(), pairs: z.array(installedPairSchema).length(3), decisionTaskId: z.string().min(1), decisionTaskKey: z.string().min(1), residual: z.literal(RESIDUAL) }).strict();

export interface Grant { /** The card that carries the owner's decision question, as it was when the grant was registered. */ decisionTaskId: string; decisionTaskKey: string; decisionId: string; decisionRevision: number; optionId: string; hash: string; canonical: string; installedBy: string; installedAt: string; pairs: ClosePair[] }
export type GrantRead = { ok: true; grant: Grant } | { ok: false; reason: string };
export interface PeerRecord { status: "installed" | "present" | "held"; message?: string; at: string; actor: string }
export type GrantRecord = { ok: true; grant: Grant; peer: PeerRecord | null; ready: boolean } | { ok: false; reason: string };

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
export const encodeGrant = (text: string, record: z.infer<typeof recordSchema>) => `${text}\n${JSON.stringify(record)}`;

const pins = new WeakMap<object, string>();
/** The pin this plugin instance holds: the release's own, except where a test names its synthetic one. */
export const pinFor = (bb: BbPluginApi): string => pins.get(bb) ?? GRANT_PIN;
/** Test support only: pins a plugin instance to a synthetic grant. Nothing in the plugin calls it. */
export const usePin = (bb: BbPluginApi, pin: string): void => { pins.set(bb, pin); };

/** Spawn Gate's latest recorded answer for this grant's hash. */
function peerOf(db: Database, hash: string): PeerRecord | null {
  const rows = db.prepare<[string, string], { actor: string; at: string; cause: string }>("SELECT actor, at, cause FROM active_card_audit WHERE path=? AND dedupe=? ORDER BY id").all(GRANT_PATH, GRANT_PEER_KEY);
  const parsed = rows.flatMap((row) => {
    try {
      const value = z.object({ v: z.literal(1), hash: z.string(), status: z.enum(["installed", "present", "held"]), message: z.string().optional() }).strict().parse(JSON.parse(row.cause.slice(row.cause.lastIndexOf("\n") + 1)));
      return value.hash === hash ? [{ status: value.status, ...(value.message ? { message: value.message } : {}), at: row.at, actor: row.actor } as PeerRecord] : [];
    } catch { return []; /* a row that cannot be read is not an answer */ }
  });
  // Monotonic: once Spawn Gate has answered installed or present, that answer stands whatever is recorded after it; until then the latest answer is shown.
  return parsed.find((row) => row.status !== "held") ?? parsed.at(-1) ?? null;
}
export const encodePeerAnswer = (text: string, hash: string, status: "installed" | "present" | "held", message?: string) => `${text}\n${JSON.stringify({ v: 1, hash, status, ...(message ? { message } : {}) })}`;

/** The installed record and Spawn Gate's stored answer, re-verified against this release's pin every time it is read: unreadable, ambiguous, altered or differently pinned means no grant. */
export function readGrantRecord(bb: BbPluginApi): GrantRecord {
  const db: Database = bb.storage.database();
  const pin = pinFor(bb);
  const rows = db.prepare<[string, string], { actor: string; at: string; cause: string }>("SELECT actor, at, cause FROM active_card_audit WHERE path=? AND dedupe=? ORDER BY id").all(GRANT_PATH, GRANT_KEY);
  if (rows.length === 0) return { ok: false, reason: "no owner-approved close is installed" };
  if (rows.length > 1) return { ok: false, reason: "the owner-approved close is recorded more than once" };
  const row = rows[0]!;
  try {
    const record = recordSchema.parse(JSON.parse(row.cause.slice(row.cause.lastIndexOf("\n") + 1)));
    const input = grantInputSchema.parse(JSON.parse(record.canonical));
    if (canonicalGrant(input) !== record.canonical || grantHash(record.canonical) !== record.hash || record.hash !== pin) return { ok: false, reason: "the installed grant does not match this release's pin" };
    const sameCards = [...record.pairs].map((pair) => pair.key).sort().join() === input.pairs.map((pair) => pair.key).sort().join();
    if (!sameCards || record.pairs.some((pair) => !input.pairs.some((given) => given.key === pair.key && given.attemptId === pair.attemptId && given.reservationId === pair.reservationId && given.childThreadId === pair.childThreadId)))
      return { ok: false, reason: "the installed grant's derived rows do not match its tuples" };
    const peer = peerOf(db, record.hash);
    return { ok: true, peer, ready: peer?.status === "installed" || peer?.status === "present",
      grant: { decisionTaskId: record.decisionTaskId, decisionTaskKey: record.decisionTaskKey, decisionId: input.decisionId, decisionRevision: input.decisionRevision, optionId: input.optionId, hash: record.hash, canonical: record.canonical, installedBy: record.installedBy, installedAt: row.at, pairs: record.pairs } };
  } catch { return { ok: false, reason: "the installed grant cannot be read" }; }
}

/** Whether any owner-approved close row exists at all, readable or not. Without one nothing is installed and the ordinary rules stand; with one that cannot be read exactly the guard fails closed. */
export const grantRowExists = (db: Database): boolean => db.prepare<[string, string], { one: number }>("SELECT 1 AS one FROM active_card_audit WHERE path=? AND dedupe=? LIMIT 1").get(GRANT_PATH, GRANT_KEY) !== undefined;

/** The grant a close may use: installed, matching the pin, and confirmed by Spawn Gate's own copy. Anything else refuses every close. */
export function readGrant(bb: BbPluginApi): GrantRead {
  const record = readGrantRecord(bb);
  if (!record.ok) return record;
  if (!record.ready) return { ok: false, reason: `the owner-approved close is installed in Work Board but Spawn Gate has not confirmed its copy${record.peer?.status === "held" ? ` (${record.peer.message ?? "held"})` : ""}; the manager repeats the registration` };
  return { ok: true, grant: record.grant };
}

/** The grant's row a request names, only when all four fields match it exactly. */
export function closePairOf(grant: Grant, input: { key: string; attemptId: string; reservationId: string; childThreadId: string }): ClosePair | undefined {
  return grant.pairs.find((pair) => pair.key === input.key && pair.attemptId === input.attemptId && pair.reservationId === input.reservationId && pair.childThreadId === input.childThreadId);
}
export const closePairOfAttempt = (grant: Grant, attemptId: string): ClosePair | undefined => grant.pairs.find((pair) => pair.attemptId === attemptId);

/** A row is spent when its attempt was released by the exceptional settlement: released as child_stopped for the grant's child, with this close's own release marker. */
export function isSpent(db: Database, pair: ClosePair): boolean {
  const row = db.prepare<[string], { state: string; outcome_cause: string | null; thread_id: string | null }>("SELECT state, outcome_cause, thread_id FROM active_card_gate_attempts WHERE attempt_id=?").get(pair.attemptId);
  return row?.state === "released" && row.outcome_cause === "child_stopped" && row.thread_id === pair.childThreadId && releasedByClose(db, pair.attemptId);
}
