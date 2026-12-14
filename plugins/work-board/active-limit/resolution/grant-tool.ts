import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { TasksApiStore } from "../../api";
import { errorMessage } from "../../shared/errors";
import { GrantRefusal, registerGrant } from "./install";

export const REGISTER_GRANT_TOOL = "work_board_register_close_grant";

const pair = z.strictObject({
  key: z.string().min(1).max(40).describe("The approved card, e.g. EXA-12"),
  attemptId: z.string().min(1).max(128), reservationId: z.string().min(1).max(64), childThreadId: z.string().startsWith("thr_").max(200),
});
export const parameters = z.strictObject({
  key: z.string().min(1).max(40).describe("The card that carries the owner's decision question, e.g. EXA-12"),
  decisionId: z.string().min(1).max(64).describe("The owner's question id"),
  decisionRevision: z.number().int().min(1).describe("The revision of the owner's answer"),
  optionId: z.string().min(1).max(64).describe("The option the owner chose"),
  pairs: z.array(pair).max(10).describe("The approved attempts, with their historical children"),
});

const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

/**
 * The one way to install the owner-approved close grant: an agent tool whose caller is the host's per-call `ctx.threadId` (the CLI's thread is caller-supplied, so the CLI only reads
 * back). The caller must be the current manager of the card's project; the grant must hash to this release's pin; the owner's own answer and the attempts are read from Work Board's records.
 */
export function registerCloseGrantTool(bb: BbPluginApi, store: TasksApiStore): void {
  bb.agents.registerTool({
    name: REGISTER_GRANT_TOOL,
    description: "Register, once, the grant for the owner-approved close of exact Spawn Gate attempts: Work Board records it and, in the same call, Spawn Gate stores its own copy. Only the current manager of the card's project can use it; the content must be exactly the grant the owner approved (a pinned hash) and the owner's own answer must be recorded on the named card. Registering closes nothing. If Spawn Gate did not confirm, closes stay refused until an exact repeat gets its confirmation; once confirmed the same grant again only reads back, and anything different is refused and audited. Read the installed grant with `bb work-board operator-close show KEY`.",
    parameters,
    async execute(input, ctx) {
      const caller = typeof ctx?.threadId === "string" ? ctx.threadId : "";
      if (!/^thr_/.test(caller)) return refuse("No calling thread context; nothing was installed");
      const parsed = parameters.safeParse(input);
      if (!parsed.success) return refuse(`Provide exactly key, decisionId, decisionRevision, optionId and pairs[{key, attemptId, reservationId, childThreadId}]; nothing was installed`);
      const { key, ...grant } = parsed.data;
      try { const result = await registerGrant(bb, store, { caller, key, text: JSON.stringify(grant) }); return result.ok ? result.text : refuse(result.text); }
      catch (error) {
        if (error instanceof GrantRefusal) return refuse(error.message);
        return refuse(`Unexpected failure: ${errorMessage(error).slice(0, 300)}; nothing was installed`);
      }
    },
  });
}
