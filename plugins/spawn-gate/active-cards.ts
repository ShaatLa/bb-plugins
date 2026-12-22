import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { ActiveCardBinding } from "./active-card-ledger";
import { StartRefusal } from "./refusal";

const id = z.string().min(1).max(200);
const scope = { taskId: id, workBoardProjectId: id, bbProjectId: id };
const count = z.number().int().nonnegative();
const limit = z.number().int().positive();
const held = z.object({
  status: z.literal("held"), reasonCode: z.enum(["project_active_card_limit", "project_active_card_launch_unresolved",
    "scope_mismatch", "card_ineligible", "attempt_conflict", "unsupported"]),
  message: z.string(), retryable: z.boolean(), occupied: count.optional(), limit: limit.optional(),
}).strict().refine(value => value.reasonCode !== "project_active_card_limit" ||
  (value.occupied !== undefined && value.limit !== undefined));
const receipt = z.object({
  ...scope, status: z.enum(["reserved", "unknown", "attachment_pending", "attached", "released"]),
  attemptId: id, reservationId: id, slot: z.enum(["new", "existing", "exempt"]), threadId: id.nullable(),
}).strict();
const off = z.object({ ...scope, status: z.literal("off"), attemptId: id, revision: count }).strict();
const reservation = z.union([off, receipt, held]);
const inspection = z.union([held, z.object({
  ...scope, status: z.literal("ok"), limit: limit.nullable(), occupied: count, revision: count,
  verified: z.boolean(), admission: z.enum(["off", "exempt", "holds_slot", "available", "full"]),
}).strict()]);
export const reconcileInput = z.object({ attemptId: id, reservationId: id }).strict();
export const reconcileOutput = z.union([receipt, held, z.object({
  status: z.literal("held"), reasonCode: z.literal("reconciliation_pending"), message: z.string(), retryable: z.literal(true),
}).strict()]);
type Scope = z.infer<z.ZodObject<typeof scope>>;

export const admissionUnavailable = () => new StartRefusal(
  "project_active_card_admission_unavailable", "Work Board could not verify active-card admission. Retry the same start later.", true,
);

export function createActiveCards(sdk: BbPluginApi["sdk"]) {
  const versions = new Set(["0.157.0", "0.157.1"]);
  const unknownMethod = (error: unknown) => typeof error === "object" && error !== null &&
    "status" in error && error.status === 404 && "code" in error && error.code === "unknown_method";

  async function legacyOff(expected: Scope, signal: AbortSignal, verifyLink: (signal: AbortSignal) => Promise<void>) {
    const plugins = await sdk.plugins.list({ signal });
    const peer = plugins.plugins.find(plugin => plugin.id === "work-board");
    if (!peer?.enabled || !versions.has(peer.version)) throw admissionUnavailable();
    await verifyLink(signal);
    const result = await sdk.plugins.callRpc({
      pluginId: "work-board", method: "getActiveCardLimit", input: { projectId: expected.workBoardProjectId },
      outputSchema: z.object({ limit: z.null(), revision: count }).passthrough(), signal,
    });
    return result.revision;
  }

  function verify(result: Scope | z.infer<typeof held>, expected: Scope) {
    if ("status" in result && result.status === "held") {
      const denial = held.parse(result);
      throw new StartRefusal(denial.reasonCode, denial.message, denial.retryable);
    }
    const value = result as Scope;
    if (value.taskId !== expected.taskId || value.bbProjectId !== expected.bbProjectId ||
        value.workBoardProjectId !== expected.workBoardProjectId) throw admissionUnavailable();
  }

  return {
    async inspect(expected: Scope, signal: AbortSignal, verifyLink: (signal: AbortSignal) => Promise<void>, recipientParent?: string) {
      signal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      let result: z.infer<typeof inspection>;
      try {
        result = await sdk.plugins.callRpc({
          pluginId: "work-board", method: "activeCards.inspect.v1",
          input: { taskId: expected.taskId, bbProjectId: expected.bbProjectId, ...(recipientParent ? { parentThreadId: recipientParent } : {}) }, outputSchema: inspection, signal,
        });
      } catch (error) {
        // The legacy fallback cannot carry recipient evidence, so it would downgrade the request.
        if (!unknownMethod(error) || recipientParent) throw admissionUnavailable();
        try { await legacyOff(expected, signal, verifyLink); } catch { throw admissionUnavailable(); }
        return;
      }
      verify(result, expected);
      if (result.status === "ok" && result.admission === "full") {
        throw new StartRefusal("project_active_card_limit", `Work Board active-card limit: ${result.occupied} of ${result.limit} slots in use.`, true);
      }
    },
    async reserve(expected: Scope, { attemptId, taskId, bbProjectId, parentThreadId, role, workBoardLaunchId }: ActiveCardBinding, signal: AbortSignal, verifyLink: (signal: AbortSignal) => Promise<void>, recipientParent?: string) {
      signal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      const input = { attemptId, taskId, bbProjectId, parentThreadId, role,
        ...(workBoardLaunchId ? { workBoardLaunchId } : {}),
        ...(!workBoardLaunchId && recipientParent === parentThreadId ? { allowRecipientDelivery: true as const } : {}) };
      let result: z.infer<typeof reservation>;
      try {
        result = await sdk.plugins.callRpc({
          pluginId: "work-board", method: "activeCards.reserve.v1", input, outputSchema: reservation, signal,
        });
      } catch (error) {
        if (!unknownMethod(error) || input.allowRecipientDelivery) throw admissionUnavailable();
        try {
          return off.parse({ ...expected, status: "off", attemptId: input.attemptId, revision: await legacyOff(expected, signal, verifyLink) });
        } catch { throw admissionUnavailable(); }
      }
      verify(result, expected);
      if (result.status === "held" || result.attemptId !== input.attemptId) throw admissionUnavailable();
      return result;
    },
    async settle(input: z.infer<typeof reconcileInput> & (
      // `operatorClose: true` marks only the approved one-time operator close's child_stopped callback. It carries no
      // authority of its own; Work Board checks the pinned pair, grant and claim. Every other call omits the key, so its
      // bytes are unchanged.
      | { outcome: "no_start" | "unknown" | "child_confirmed" | "child_stopped"; threadId?: string }
      | { outcome: "child_stopped"; threadId: string; operatorClose: true }
    ), signal: AbortSignal) {
      const tag = (input as { operatorClose?: unknown }).operatorClose;
      if ("operatorClose" in input && (tag !== true || input.outcome !== "child_stopped")) {
        throw admissionUnavailable();
      }
      const result = await sdk.plugins.callRpc({
        pluginId: "work-board", method: "activeCards.settle.v1", input,
        outputSchema: z.union([receipt, held]), signal,
      });
      if (result.status !== "held" && (result.attemptId !== input.attemptId || result.reservationId !== input.reservationId)) {
        throw admissionUnavailable();
      }
      return result;
    },
  };
}
