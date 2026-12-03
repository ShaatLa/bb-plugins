import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { StartRefusal } from "./refusal";
import { legacyWorkBoardSetting, type WorkBoardCard } from "./work-board";

const gatedRoles = new Set(["executor", "designer", "qa"]);

const revision = z.number().int().nonnegative().nullable();
const allowedReasons = new Set(["off", "approved", "fast_path", "planning_not_required"]);
const gateState = z.object({
  enabled: z.boolean(),
  blocked: z.boolean(),
  reason: z.string().trim().min(1),
  recapRevision: revision,
  approvedRecapRevision: revision,
}).refine(gate => {
  if (!gate.enabled) return !gate.blocked && gate.reason === "off";
  if (gate.blocked) return !allowedReasons.has(gate.reason);
  if (gate.reason === "approved") {
    return gate.recapRevision !== null && gate.recapRevision > 0 && gate.recapRevision === gate.approvedRecapRevision;
  }
  return gate.reason === "fast_path" || gate.reason === "planning_not_required";
});
const planResponse = z.object({ recapGate: gateState });
const configResponse = z.object({
  projectId: z.string(),
  values: z.object({ requireRecapApproval: z.enum(["on", "off"]).nullish() }),
});

function blockedMessage(key: string, gate: z.infer<typeof gateState>) {
  const prefix = gate.recapRevision === null
    ? `${key}: no current Recap revision.`
    : `${key}: Recap revision ${gate.recapRevision}.`;
  switch (gate.reason) {
    case "plan_not_approved":
      return prefix + " The card needs an approved plan. The owner must press Approve on the current Recap once it is ready.";
    case "recap_refresh_required":
      return prefix + " Refresh the Recap after the scope change. The owner must press Approve on the refreshed Recap.";
    case "recap_missing":
      return prefix + " Add the current Recap. The owner must press Approve once it is available.";
    case "recap_changes_requested":
      return prefix + " Address the requested changes. The owner must press Approve on the updated Recap.";
    case "recap_not_approved":
      if (gate.recapRevision !== null) return prefix + " The owner must press Approve on this Recap before starting.";
      return prefix + " The owner must press Approve on the current Recap once it is available.";
    default:
      return prefix + " The owner must press Approve on the current Recap once it is ready.";
  }
}

export async function requireRecapApproval(sdk: BbPluginApi["sdk"], card: WorkBoardCard, role: string, signal: AbortSignal) {
  if (!gatedRoles.has(role)) return;
  const rpcSignal = () => AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  if (card.task.id) {
    const result = await sdk.plugins.callRpc({
      pluginId: "work-board", method: "getTaskPlan", input: { taskId: card.task.id },
      outputSchema: planResponse, signal: rpcSignal(),
    }).catch(() => undefined);
    signal.throwIfAborted();
    const gate = planResponse.safeParse(result);
    if (gate.success) {
      if (gate.data.recapGate.blocked) {
        throw new StartRefusal("recap_approval_required", blockedMessage(card.task.key, gate.data.recapGate));
      }
      return;
    }
  }
  if (card.project.id) {
    const result = await sdk.plugins.callRpc({
      pluginId: "work-board", method: "config.get", input: { projectId: card.project.id, key: "requireRecapApproval" },
      outputSchema: configResponse, signal: rpcSignal(),
    }).catch((error: unknown) => legacyWorkBoardSetting(error, "requireRecapApproval") ? "legacy" as const : undefined);
    signal.throwIfAborted();
    if (result === "legacy") return;
    const config = configResponse.safeParse(result);
    if (config.success && config.data.projectId === card.project.id && config.data.values.requireRecapApproval !== "on") return;
  }
  throw new StartRefusal("recap_gate_unavailable", `${card.task.key}: Work Board could not verify Recap approval. Restore Work Board access and retry.`);
}
