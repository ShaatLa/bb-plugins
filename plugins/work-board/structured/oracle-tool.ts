import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { TasksApiStore } from "../api";
import { errorMessage } from "../shared/errors";
import { ORACLE_ANSWER_TOOL, OracleRefusal } from "./oracle";
import { createStructuredStore } from "./store";

const id = z.string().min(1).max(64);
/** The strict input: a decision answer or the explicit statement that Oracle cannot decide, never both and never an actor. */
export const parameters = z.strictObject({
  cardId: id.describe("cardId from the message"),
  questionId: id.describe("questionId from the message"),
  revision: z.number().int().positive().describe("revision from the message, or the revision this tool returned for your own answer"),
  selectedOptionIds: z.array(id).max(20).refine(ids => new Set(ids).size === ids.length, "Option IDs must be distinct").optional().describe("Option IDs shown in the message"),
  answerText: z.string().max(10_000).refine(text => text.trim().length > 0, "answerText must not be blank").optional().describe("Free-text answer"),
  cannotDecide: z.literal(true).optional().describe("Set to true when you cannot decide; in test mode give the reason in answerText"),
});

const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
const done = (value: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });

/**
 * The one way Oracle answers: the caller is the host's per-call thread and project, never a field of the input, and the
 * ordinary CLI or RPC cannot write an Oracle answer. The shared answer service re-checks the caller, binding, generation and
 * revision inside its own write; a refusal changes nothing.
 */
export function registerOracleAnswerTool(bb: BbPluginApi, store: TasksApiStore): ReturnType<typeof createStructuredStore> {
  const structured = createStructuredStore(bb, store);
  bb.agents.registerTool({
    name: ORACLE_ANSWER_TOOL,
    description: "Answer a routed Work Board question in autonomous mode, or save an opinion in test mode. Use cardId, questionId and revision from the message. In test mode give your chosen selectedOptionIds and explain your opinion in answerText. In autonomous mode give selectedOptionIds, answerText, or both for a multiple-choice question. A check takes exactly one option, and a Reject needs remarks in answerText. If you cannot decide, use cannotDecide: true; in test mode add the reason in answerText, and in autonomous mode provide it alone. A test opinion does not answer the question. A rejection changes nothing: read it and stop, unless it asks you to call again.",
    parameters,
    async execute(raw, ctx) {
      const threadId = typeof ctx?.threadId === "string" ? ctx.threadId : "";
      const projectId = typeof ctx?.projectId === "string" ? ctx.projectId : "";
      if (!threadId.startsWith("thr_") || !projectId.startsWith("proj_")) return fail("Use this tool from a verified BB project session.");
      const parsed = parameters.safeParse(raw);
      if (!parsed.success) return fail("Provide cardId, questionId and revision, and either selectedOptionIds and/or answerText, or only cannotDecide: true.");
      const input = parsed.data;
      // Presence decides, not content: an empty list or text next to cannotDecide is still an answer field.
      const present = input.selectedOptionIds !== undefined || input.answerText !== undefined;
      const answering = (input.selectedOptionIds?.length ?? 0) > 0 || input.answerText !== undefined;
      const caller = { threadId, projectId, cardId: input.cardId };
      try {
        const opinion = structured.saveOpinion(input, caller);
        if (opinion) return done({ questionId: opinion.questionId, revision: opinion.revision, opinion: "saved" });
        if (input.cannotDecide ? present : !answering) return fail("Provide an answer (selectedOptionIds and/or answerText), or only cannotDecide: true.");
        if (input.cannotDecide) {
          const declined = structured.declineAsOracle({ questionId: input.questionId, revision: input.revision }, caller);
          return done({ questionId: declined.questionId, revision: declined.revision, routing: "owner" });
        }
        const result = await structured.answerAsOracle({
          questionId: input.questionId, revision: input.revision, selectedOptionIds: input.selectedOptionIds ?? [],
          answerText: input.answerText ?? null, authorName: "Oracle",
        }, caller);
        // The committed revision, returned at once. Notices and bookkeeping run after it and are logged apart, never as a refusal of the answer.
        void result.effects?.then(effects => { if (effects.transport === "failed" || effects.bookkeeping === "failed") bb.log.warn(`oracle_answer_effects question=${result.question.id} revision=${result.question.revision} transport=${effects.transport} bookkeeping=${effects.bookkeeping}`); });
        return done({ questionId: result.question.id, revision: result.question.revision });
      } catch (error) {
        if (error instanceof OracleRefusal) return fail(error.message);
        bb.log.warn(`oracle_answer_failed question=${input.questionId} cause=${errorMessage(error).slice(0, 80)}`);
        return fail("The answer could not be saved. Nothing changed.");
      }
    },
  });
  return structured;
}
