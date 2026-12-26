import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { cardRole, reportToParent, type ReportProgress, type TasksApiStore } from ".";
import { handlers as delegationHandlers } from "../delegate";
import { errorMessage } from "../shared/errors";

export const REPORT_TOOL = "work_board_report";

const parameters = z.strictObject({
  key: z.string().min(1).describe("Card key"),
  kind: z.string().min(1).optional().describe("Configured report type; list with `bb work-board report-types`"),
  incident: z.boolean().optional().describe("true: send an incident to the manager. Give exactly one of kind or incident"),
  need: z.string().optional().describe("Required for question and blocker: what the recipient must decide or do"),
  body: z.string().describe("Report Markdown"),
});

/** A session that took its card by message is never attached by title; its first report attaches it. */
async function attachCardSession(bb: BbPluginApi, store: TasksApiStore, taskId: string, threadId: string): Promise<{ attached: boolean; warnings: string[] }> {
  try {
    const role = await cardRole(bb, store, taskId, threadId);
    if (!role.parentThreadId || role.attached || role.helper) return { attached: false, warnings: [] };
    await delegationHandlers(bb, store).taskThreadsAttach({ taskId, threadId });
    return { attached: true, warnings: [] };
  } catch (error) {
    return { attached: false, warnings: [`Could not attach ${threadId} to the card: ${errorMessage(error)}; run bb work-board attach KEY`] };
  }
}

/** The one path of a report, shared by the CLI command and the tool. */
export async function reportAndAttach(bb: BbPluginApi, store: TasksApiStore, input: Parameters<typeof reportToParent>[2], progress?: ReportProgress) {
  const result = await reportToParent(bb, store, input, progress);
  return { ...result, ...await attachCardSession(bb, store, input.taskId, input.threadId) };
}

const refuse = (text: string) => ({ content: [{ type: "text" as const, text: `${text}; nothing was recorded` }], isError: true });

export function registerReportTool(bb: BbPluginApi, store: TasksApiStore): void {
  bb.agents.registerTool({
    name: REPORT_TOOL,
    description: "Send a report on a card from text you already have, like `bb work-board report`: Work Board records it, picks the recipients and returns one receipt per role. Never repeat a recorded report.",
    parameters,
    async execute(raw, ctx) {
      const threadId = ctx?.threadId;
      if (!threadId?.startsWith("thr_")) return refuse("No calling thread context");
      const parsed = parameters.safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return refuse(`Invalid input ${issue?.path.join(".") ?? ""}: ${issue?.message ?? ""}`);
      }
      const { key, kind, incident, need, body } = parsed.data;
      if ((kind !== undefined) === (incident === true)) return refuse("Give exactly one of kind or incident: true");
      const address = key.trim().toUpperCase();
      const task = store.tasks.getTaskByKey(address) ?? store.tasks.getTask(address);
      if (!task) return refuse(`Card ${key} was not found`);
      const progress: ReportProgress = { wrote: false, stateUpdated: false, receipts: [] };
      try {
        const result = await reportAndAttach(bb, store, { taskId: task.id, threadId, kind: kind ?? "incident", incident, body, need }, progress);
        const { accepted, stateUpdated, attached, receipts, warnings, failed } = result;
        return JSON.stringify({
          accepted, complete: true, stateUpdated, attached, receipts, warnings,
          ...(failed ? { note: "Saved. Do not repeat this call: it reports again to recipients already reached. See report-log." } : {}),
        });
      } catch (error) {
        if (!progress.wrote) return refuse(errorMessage(error));
        // Something is saved; an error result would invite a second report.
        bb.log.warn(`A report on ${task.key} was recorded; a later step failed: ${errorMessage(error)}`);
        return JSON.stringify({
          accepted: true, complete: false, stateUpdated: progress.stateUpdated, receipts: progress.receipts, error: errorMessage(error),
          note: `Recorded, but not finished. Do not repeat this call; check \`bb work-board report-log ${task.key}\`.`,
        });
      }
    },
  });
}
