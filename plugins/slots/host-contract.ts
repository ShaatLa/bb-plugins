import { z } from "zod";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { dockerUnknownCodes } from "./docker-health.js";
import { presenceHostContract } from "./presence.js";
import { INPUT_CLEANUP_RESULTS, DISK_RECLAIM_RESULTS } from "./contract.js";
import { REG_ID } from "./orphans.js";
import { mirrorRecoverInputSchema, mirrorRecoverOutputSchema } from "./mirror-recover-schema.js";

const code = z.enum(dockerUnknownCodes);
/** One machine's raw Docker health: the macOS file table and its old test containers, each with the reason when it is null. */
export const dockerProbeSchema = z.object({
  files: z.object({ used: z.number().int().nonnegative(), limit: z.number().int().positive() }).strict().nullable(),
  filesUnknown: code.nullable(),
  containers: z.array(z.object({ id: z.string().regex(/^[0-9a-f]{64}$/), slot: z.string().max(200).nullable() }).strict()).max(200).nullable(),
  containersUnknown: code.nullable(),
}).strict();
export type DockerProbe = z.infer<typeof dockerProbeSchema>;
const int = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const regId = z.string().regex(REG_ID);
export const procRowSchema = z.object({ pid: int, ppid: int, pgid: int, start: z.string().max(40), startedAt: int, sess: z.string().max(40).optional(), cwd: z.string().max(1024).optional() }).strict();
export const proofSchema = z.object({ regId, uid: int, leaderPid: int, leaderStart: z.string().max(40), pgid: int, launcherPid: int, launcherStart: z.string().max(40), createdAt: int,
  survivors: z.array(z.object({ pgid: int, members: z.array(z.object({ pid: int, start: z.string().max(40) }).strict()).max(64) }).strict()).max(7).optional() }).strict();
/** One machine's process table slice for the registered runs asked about, plus the launcher proofs on disk. */
export const procSnapshotSchema = z.object({ at: int, uid: int, complete: z.boolean(), cwdKnown: z.boolean(), selfChain: z.array(int).max(40), rows: z.array(procRowSchema).max(3000), proofs: z.array(proofSchema).max(64), proofStates: z.array(z.object({ regId, state: z.enum(["ok", "missing", "unreadable", "invalid"]) }).strict()).max(8).optional() }).strict();
const finiteMs = z.number().min(0).max(1e13);
/** One machine's cumulative CPU counters with its monotonic clock around the read; strict, so a reading of another shape is a failed one. */
export const cpuSampleSchema = z.object({
  readStartMs: finiteMs, readEndMs: finiteMs, hostUtcMs: int, cpus: z.number().int().min(1).max(4096), tickMs: z.number().positive().max(1000),
  ticks: z.object({ user: int, nice: int, system: int, idle: int }).strict(), load1: z.number().min(0).max(1e6),
}).strict().refine(r => r.readEndMs >= r.readStartMs, "the read ends before it starts");
/** Methods of Slots' host entry: presence works on its own; dockerHealth reads only the profile's local socket under that machine's home; inputCleanup removes one use's carried input copy under that machine's own staging folder. */
export const slotsHostContract = defineRpcContract({
  ...presenceHostContract,
  dockerHealth: {
    input: z.object({ profile: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), prefix: z.string().regex(/^[A-Za-z0-9_.-]{0,64}$/) }).strict(),
    output: dockerProbeSchema,
  },
  inputCleanup: {
    input: z.object({ useId: z.string().regex(/^use-\d{1,18}$/) }).strict(),
    output: z.object({ result: z.enum(INPUT_CLEANUP_RESULTS) }).strict(),
  },
  /** Clears the Go cache of Slots, then removes this machine's work mirrors, until its free disk reaches `minFreeBytes`, under the wrapper's own rules (never an active run's, never one with files not yet returned). The cleanup is fixed text bundled in the host entry; the call carries only the number. A host with an older entry answers "unknown method". */
  reclaimDisk: {
    input: z.object({ minFreeBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict(),
    output: z.object({ result: z.enum(DISK_RECLAIM_RESULTS), removed: int, freedBytes: int, freeBefore: int.optional(), freeAfter: int.optional() }).strict(),
  },
  /** The explicit recovery of an unreturned work mirror on this machine: `list` the markers, `plan` (read only) or `apply` (a verified backup first, then the markers go). The helper is fixed text bundled in the host entry; the call carries only the mode and a validated key. A host with an older entry answers "unknown method". */
  mirrorRecover: { input: mirrorRecoverInputSchema, output: mirrorRecoverOutputSchema },
  /** Whole-system CPU counters; no input, no process data. A host with an older entry answers "unknown method", which the series records as `no-host-sampler`. */
  cpuSample: { input: z.object({}).strict(), output: cpuSampleSchema },
  /** `regIds` drive the run's groups; `peerRegIds` only fetch other live runs' proofs; `launcherPids` are looked up on their own, whatever the proof file says. */
  procSnapshot: { input: z.object({ regIds: z.array(regId).max(8), peerRegIds: z.array(regId).max(56), pgids: z.array(int).max(64), launcherPids: z.array(int).max(8) }).strict(), output: procSnapshotSchema },
});
