import { z } from "zod";

/** The explicit recovery of an unreturned work mirror (`bb slots mirror recover`): what the machine's host entry answers. Strict and bounded, so a bad answer is an error, never a view. */
export const MIRROR_KEY = /^[0-9a-f]{16}(?:-git)?$/;
export const RECOVER_MODES = ["list", "plan", "apply"] as const;
export type RecoverMode = (typeof RECOVER_MODES)[number];
export const RECOVER_STATES = ["none", "packed", "missing", "incomplete", "skipped", "failed", "unreadable", "unknown", "ignored"] as const;
export const RECOVER_CHECKS = ["busy", "no-baseline", "writer-possible", "no-space", "too-large"] as const;
export const RECOVER_REFUSALS = ["busy", "writer-possible", "no-baseline", "no-space", "too-large", "backup-failed", "no-marker", "no-mirror", "marker-link", "unsafe", "timeout", "timeout-risk", "too-many-markers", "helper-failed"] as const;
/** At most this many markers, paths and deleted paths are listed; the counts always say how many there are. */
export const RECOVER_LIST_MAX = 200;
export const RECOVER_PATHS_MAX = 200;
export const RECOVER_DELETED_MAX = 20;
export const RECOVER_PLAN_MARKERS_MAX = 20;

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const text = (max: number) => z.string().max(max);
const key = z.string().regex(MIRROR_KEY);
export const recoverMarkerSchema = z.object({
  key, nonce: text(32), ageSeconds: count, attempt: z.string().regex(/^term_[a-z0-9]{10}$/).nullable(), state: z.enum(RECOVER_STATES), expired: z.boolean(), blocksRuns: z.boolean(),
}).strict();
export type RecoverMarker = z.infer<typeof recoverMarkerSchema>;
const listSchema = z.object({ result: z.literal("list"), total: count, markers: z.array(recoverMarkerSchema).max(RECOVER_LIST_MAX) }).strict();
const planSchema = z.object({
  result: z.literal("plan"), key, markerCount: count, markers: z.array(recoverMarkerSchema).max(RECOVER_PLAN_MARKERS_MAX), ignored: z.array(text(32)).max(RECOVER_PLAN_MARKERS_MAX),
  changed: z.object({ count, bytes: count }).strict(), deleted: z.object({ count }).strict(),
  paths: z.array(z.object({ path: text(80), type: z.enum(["f", "l"]), size: count }).strict()).max(RECOVER_PATHS_MAX), pathsTruncated: z.boolean(),
  deletedPaths: z.array(text(80)).max(RECOVER_DELETED_MAX), deletedTruncated: z.boolean(),
  resultFolders: count, resultBytes: count, plannedBytes: count, freeBytes: count.nullable(), backupFolder: text(300),
  checks: z.array(z.object({ code: z.enum(RECOVER_CHECKS), ok: z.boolean(), detail: text(300) }).strict()).max(RECOVER_CHECKS.length), ready: z.boolean(),
}).strict();
const appliedSchema = z.object({
  result: z.literal("applied"), key, backup: text(300), changed: z.object({ count, bytes: count }).strict(), deleted: z.object({ count }).strict(),
  copied: z.object({ files: count, bytes: count }).strict(), markersRemoved: z.array(text(32)).max(50), markersKept: z.array(text(32)).max(50), residual: text(400),
}).strict();
const refusedSchema = z.object({ result: z.literal("refused"), code: z.enum(RECOVER_REFUSALS), detail: text(400), backup: text(300).nullable() }).strict();
export const mirrorRecoverOutputSchema = z.discriminatedUnion("result", [listSchema, planSchema, appliedSchema, refusedSchema]);
export type MirrorRecoverOutput = z.infer<typeof mirrorRecoverOutputSchema>;
export type MirrorRecoverPlan = Extract<MirrorRecoverOutput, { result: "plan" }>;
export type MirrorRecoverApplied = Extract<MirrorRecoverOutput, { result: "applied" }>;
/** What a caller asks one machine for: `list` takes no key, `plan` and `apply` need one. */
export const mirrorRecoverInputSchema = z.object({ mode: z.enum(RECOVER_MODES), key: z.string().regex(MIRROR_KEY).optional() }).strict()
  .refine(p => (p.mode === "list") === (p.key === undefined), "list takes no key; plan and apply need one");
export type MirrorRecoverInput = z.infer<typeof mirrorRecoverInputSchema>;

/**
 * The deadlines, nested so the innermost one fires first and its message survives: the helper on the machine, then the host call (5 s more),
 * then the wait of the server and the command line (10 s more again).
 */
export const recoverHelperMs = (mode: RecoverMode) => (mode === "apply" ? 600_000 : 60_000);
export const recoverHostCallMs = (mode: RecoverMode) => recoverHelperMs(mode) + 5_000;
export const recoverServerMs = (mode: RecoverMode) => recoverHostCallMs(mode) + 10_000;
/** The words of a recovery that ran out of time: a copy in progress is recognisable by its PARTIAL file, and a kill between two removals leaves the removed markers backed up. */
export const RECOVER_TIMEOUT_TEXT = "timed out; the backup folder may be partial (look for `<key>-*` holding a `PARTIAL` file) and markers may be partly removed, each only after a verified backup; run the dry run (plan) and then the command again";
