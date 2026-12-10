import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { GATE_PLUGIN, OPERATOR_CLOSE_GRANT_METHOD, OPERATOR_CLOSE_METHOD, operatorCloseGrantOutputSchema, operatorCloseOutputSchema, type OperatorCloseGrantInput, type OperatorCloseInput } from "../../shared/active-gate";
import { errorMessage } from "../../shared/errors";

const CALL_TIMEOUT_MS = 30_000;

/** What Spawn Gate's closed method answered, reduced to what Work Board may act on. Anything not named here leaves the pair as it was. */
export type PeerAnswer =
  | { kind: "answered"; status: "verified" | "closed"; dispatchAt?: string }
  | { kind: "held"; message: string; retryable: boolean }
  | { kind: "unreachable"; message: string };

/** One call of Spawn Gate's close method, for one phase. The answer must name exactly the attempt, reservation and child that were sent. */
export async function callOperatorClose(bb: BbPluginApi, input: OperatorCloseInput): Promise<PeerAnswer> {
  try {
    const answer = await bb.sdk.plugins.callRpc({ pluginId: GATE_PLUGIN, method: OPERATOR_CLOSE_METHOD, input, outputSchema: operatorCloseOutputSchema, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    const parsed = operatorCloseOutputSchema.safeParse(answer);
    if (!parsed.success) return { kind: "unreachable", message: "Spawn Gate answered with an unknown shape" };
    const data = parsed.data;
    if (data.status === "held") return { kind: "held", message: data.message, retryable: data.retryable };
    if (data.attemptId !== input.attemptId || data.reservationId !== input.reservationId || data.childThreadId !== input.childThreadId) return { kind: "unreachable", message: "Spawn Gate answered for another attempt or child" };
    if (input.phase === "verify" && data.status !== "verified") return { kind: "unreachable", message: "Spawn Gate answered a verify with another phase" };
    return { kind: "answered", status: data.status, ...(data.dispatchAt ? { dispatchAt: data.dispatchAt } : {}) };
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? (error as { code: unknown }).code : undefined;
    return { kind: "unreachable", message: code === "unknown_method" ? "this Spawn Gate cannot close an approved attempt yet; update it first" : `Spawn Gate could not be reached (${errorMessage(error).slice(0, 200)})` };
  }
}

/** Spawn Gate's answer to the one-time install of its copy of the approval, reduced to what Work Board stores: installed, present, or held with the reason. */
export type GrantPeerAnswer = { status: "installed" | "present" } | { status: "held"; message: string };
export async function callOperatorCloseGrant(bb: BbPluginApi, input: OperatorCloseGrantInput): Promise<GrantPeerAnswer> {
  try {
    const answer = await bb.sdk.plugins.callRpc({ pluginId: GATE_PLUGIN, method: OPERATOR_CLOSE_GRANT_METHOD, input, outputSchema: operatorCloseGrantOutputSchema, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    const parsed = operatorCloseGrantOutputSchema.safeParse(answer);
    if (!parsed.success) return { status: "held", message: "Spawn Gate answered with an unknown shape" };
    if (parsed.data.status === "held") return { status: "held", message: parsed.data.message };
    return parsed.data.pairs === input.pairs.length ? { status: parsed.data.status } : { status: "held", message: "Spawn Gate installed another number of pairs" };
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? (error as { code: unknown }).code : undefined;
    return { status: "held", message: code === "unknown_method" ? "this Spawn Gate cannot take the approval yet; update it first" : `Spawn Gate refused or could not be reached (${errorMessage(error).slice(0, 200)})` };
  }
}
