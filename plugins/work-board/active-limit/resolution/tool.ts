import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { TasksApiStore } from "../../api";
import { errorMessage } from "../../shared/errors";
import { closeService, CloseRefusal, TOOL_NAME, type CloseService } from "./service";

export const parameters = z.strictObject({
  key: z.string().min(1).max(40).describe("Card key, e.g. EXA-12"),
  attemptId: z.string().min(1).max(128).describe("The attempt's id, exactly as approved"),
  reservationId: z.string().min(1).max(64).describe("The attempt's reservation id, exactly as approved"),
  childThreadId: z.string().startsWith("thr_").max(200).describe("The attempt's historical child, exactly as approved"),
});

const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

export function registerCloseApprovedAttemptTool(bb: BbPluginApi, store: TasksApiStore, service: CloseService = closeService(bb, store)): CloseService {
  bb.agents.registerTool({
    name: TOOL_NAME,
    description: "One-time close of one of at most three Spawn Gate launch attempts the owner approved by a recorded decision and the BP manager installed as a grant, as child_stopped for the attempt's historical child. Only the current manager of the card's project can use it (the host names the caller), and the approval is spent per attempt, by the release. Name the card key, attemptId, reservationId and childThreadId exactly. It attaches no role, writes no no_start and starts nothing. If it answers claimed (the claim is parked, nothing is settled, the approval is not spent) or released (Work Board's release is committed, Spawn Gate's confirmation is pending) with the reason, call it again with the same arguments to carry on; a finished close answers from its records and writes nothing.",
    parameters,
    async execute(raw, ctx) {
      const caller = ctx?.threadId;
      if (!caller?.startsWith("thr_")) return refuse("No calling thread context; nothing was changed");
      const parsed = parameters.safeParse(raw);
      if (!parsed.success) return refuse(`Invalid input: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "value"}: ${issue.message}`).join("; ")}; nothing was changed`);
      try {
        return JSON.stringify(await service.close(caller, parsed.data), null, 2);
      } catch (error) {
        if (error instanceof CloseRefusal) return refuse(error.message);
        return refuse(`Unexpected failure: ${errorMessage(error).slice(0, 300)}. Call the tool again with the same arguments to read where it stands`);
      }
    },
  });
  return service;
}
