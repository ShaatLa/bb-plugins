import { defineRpcContract, experimental_PluginRpcRefusal, type BbPluginApi, type ExperimentalPluginRpcHandlerContext, type PluginRpcHandlers } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { TasksApiStore } from "../api";
import { tasksRpcContract } from "../shared/contract";
import { errorMessage } from "../shared/errors";
import { launchRole, profileKey, profileTuple, builderInputsSchema, attemptInput, SPAWN_GATE, staffingPeerMethods, staffingToolInput } from "../shared/staffing";
import { staffingPair } from "../shared/staffing-pair";
import { staffingClaimV2, staffingCapabilitiesV2, STAFFING_BOARD_METHODS_V2 } from "../shared/staffing-v2";
import { staffingService, StaffingError } from "./service";

export const STAFFING_TOOL = "work_board_staffing";

/** The flat shape an agent tool takes; `staffingToolInput` then checks the one action it names. */
export const toolParameters = z.strictObject({
  action: z.enum(["declare", "select_planner", "propose", "decide", "override", "retry", "emergency", "successor"]).describe("Which step: declare roles, select_planner, propose a profile, decide a mismatch, override, retry after a refusal, emergency (manual start), or successor (a logged replacement for a started role whose session is detached, archived, deleted or missing)"),
  key: z.string().min(1).describe("Card key, e.g. EXA-12"),
  role: launchRole.optional().describe("executor, designer or qa"),
  roles: z.array(z.object({ role: launchRole, reason: z.string() })).optional().describe("declare: the roles the card needs, each with a reason"),
  pair: staffingPair.optional().describe("v2: strength and effort from the project staffing catalog"),
  profile: profileKey.optional().describe("A profile key from the Spawn Gate catalog (bb agent-spawn-gate profiles list)"),
  reason: z.string().optional().describe("A short reason for this step"),
  heavyReason: z.string().optional().describe("propose: why a heavy profile is needed when the heavy-model share is above its target"),
  choose: z.enum(["planner", "lead"]).optional().describe("decide: accept the planner's proposal or keep the lead's"),
  expectedRevision: z.number().int().optional().describe("decide/override/successor: the role revision you read in bb work-board staffing show"),
  previousAttemptId: z.string().optional().describe("successor: the attempt id of the role's last confirmed launch (the one being replaced), from bb work-board staffing show (--json has it too)"),
  plannerThreadId: z.string().optional().describe("select_planner: the attached planner to bind"),
  inputs: builderInputsSchema.optional().describe("The launch inputs: task, boundary, consumers, brief, planPart, environment"),
  aboveDefaultReason: z.string().optional().describe("Why the profile is above the role's default tier"),
  providerId: profileTuple.shape.providerId.optional().describe("emergency/successor: explicit provider (with modelId and effort), instead of a profile"),
  modelId: profileTuple.shape.modelId.optional(),
  effort: profileTuple.shape.effort.optional(),
});

const forbidden = () => new experimental_PluginRpcRefusal({ code: "forbidden", message: "Only Spawn Gate may read staffing claims." });

type Names = "getStaffing" | "getStaffingSetting" | "updateStaffingSetting";
const services = new WeakMap<BbPluginApi, ReturnType<typeof staffingService>>();
/** One service per plugin instance: the app's reads, the tool, the peer method and the sweep all share its serialized passes. */
export function staffingFor(bb: BbPluginApi, store: TasksApiStore) {
  let service = services.get(bb);
  if (!service) services.set(bb, service = staffingService(bb, store));
  return service;
}

export function registerStaffing(bb: BbPluginApi, store: TasksApiStore) {
  const service = staffingFor(bb, store);
  bb.rpc.register(defineRpcContract({
    ...staffingPeerMethods,
    activateStaffingV2: tasksRpcContract.activateStaffingV2,
    "staffing.claim.get.v2": { input: attemptInput, output: staffingClaimV2 },
    "staffing.capabilities.v2": { input: z.strictObject({}), output: staffingCapabilitiesV2(STAFFING_BOARD_METHODS_V2) },
  }), {
    activateStaffingV2: ({ projectId }, context) => {
      if (context.experimental_caller.kind === "plugin") {
        throw new experimental_PluginRpcRefusal({ code: "forbidden", message: "Only Work Board settings activate staffing v2." });
      }
      return service.activateV2(projectId);
    },
    "staffing.claim.get.v1": (input, context: ExperimentalPluginRpcHandlerContext) => {
      if (context.experimental_caller.kind !== "plugin" || context.experimental_caller.pluginId !== SPAWN_GATE) throw forbidden();
      return service.claimGet(input.attemptId);
    },
    "staffing.claim.get.v2": (input, context) => {
      if (context.experimental_caller.kind !== "plugin" || context.experimental_caller.pluginId !== SPAWN_GATE) throw forbidden();
      return service.claimGetV2(input.attemptId);
    },
    "staffing.capabilities.v2": (_input, context) => {
      if (context.experimental_caller.kind !== "plugin" || context.experimental_caller.pluginId !== SPAWN_GATE) throw forbidden();
      return { protocol: 2 as const, methods: [...STAFFING_BOARD_METHODS_V2] };
    },
  });
  bb.agents.registerTool({
    name: STAFFING_TOOL,
    description: "Staff a Work Board card's launch roles. The lead declares the roles (executor, designer, QA); the lead and the plan's planner each propose a Spawn Gate catalog selection per role (a profile in v1, a strength and effort pair in v2; see bb work-board staffing catalog KEY) with a short reason; equal proposals agree, otherwise the lead decides. Once agreed and every gate allows it, Work Board starts the session through Spawn Gate. Actions: declare, select_planner, propose, decide, override, retry, emergency (manual start after a blocked or refused automatic start), successor (the current lead starts a logged replacement for a started role whose session is detached, archived, deleted or missing; it needs a reason, expectedRevision and previousAttemptId, goes through the same Spawn Gate admission and gates, takes an explicit profile, pair or providerId, modelId and effort when one is given; if it is omitted, the agreed selection is reused only when the last confirmed launch used it, and otherwise an explicit selection is required, and is refused while the previous session is still attached and live; a refusal starts with its [code]). The caller is the verified calling thread.",
    parameters: toolParameters,
    async execute(input, ctx) {
      // `successor` is told apart before the arguments are parsed: only its refusals start with a `[code]`; the other actions keep their answers.
      const successor = (input as { action?: unknown } | null)?.action === "successor";
      const fail = (text: string, code?: string) => ({ content: [{ type: "text" as const, text: successor && code ? `[${code}] ${text}` : text }], isError: true });
      const caller = ctx?.threadId;
      if (!caller?.startsWith("thr_")) return fail("No calling thread context; nothing was changed", "missing_caller");
      const parsed = staffingToolInput.safeParse(Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)));
      if (!parsed.success) return fail(`Invalid input for ${(input as { action?: string }).action}: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "value"}: ${issue.message}`).join("; ")}; nothing was changed`, "invalid_input");
      try { return await service.act(caller, parsed.data); } catch (error) {
        if (error instanceof StaffingError) return fail(`${error.message}; nothing was changed`, error.code ?? "refused");
        // An unexpected failure is not an expected refusal: no code, and after a possible admission nothing is said about the card staying unchanged.
        return successor
          ? fail(`Unexpected failure: ${errorMessage(error)}. The successor start may already have been requested; read bb work-board staffing show before repeating`)
          : fail(`${errorMessage(error)}; nothing was changed`);
      }
    },
  });
  bb.background.schedule("staffing", "* * * * *", () => service.sweep());
  void service.sweep().catch((error) => bb.log.warn(`Staffing startup pass failed: ${errorMessage(error)}`));
  return service;
}

/** The app's and CLI's reads, and the owner's switch. */
export function staffingHandlers(service: ReturnType<typeof staffingService>): Pick<PluginRpcHandlers<typeof tasksRpcContract>, Names> {
  return {
    getStaffing: ({ taskId }) => service.view(taskId),
    getStaffingSetting: ({ projectId }) => service.settingOf(projectId),
    updateStaffingSetting: async ({ projectId, enabled }) => {
      try { return await service.setting(projectId, enabled); } catch (error) { throw error instanceof StaffingError ? new Error(error.message) : error; }
    },
  };
}
