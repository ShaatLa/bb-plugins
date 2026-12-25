import { mockupFile, uiMark } from "../db/oracle-routes";
import { questionSchema, type TaskQuestion } from "../shared/contract";
import { ORACLE_ANSWER_TOOL, ORACLE_HEADER } from "./oracle-batch";

/**
 * The UI Oracle's message: one question revision per message, never merged with another. The decision Oracle's format is separate and
 * unchanged.
 */
export const UI_ORACLE_PREFIX = `${ORACLE_HEADER}[work-board:ui-oracle-question:v1]\n`;
export const UI_ORACLE_ANSWER_INSTRUCTIONS = `Open the mockup with \`bb work-board attachment get <mockup.attachmentId> --out <path>\`. Then call ${ORACLE_ANSWER_TOOL} with cardId, questionId and revision from this message. For a check, give exactly one option ID in selectedOptionIds; a Reject needs your remarks in answerText. For a decision, supply selectedOptionIds using the option IDs shown, answerText, or both for a multiple-choice question. If you cannot open the mockup or data is missing, supply cannotDecide: true instead; that is not a rejection. To revise your own answer, use the revision returned by the tool. If the tool rejects the request, stop and read its error. Do not retry an old revision.`;

type Database = Parameters<typeof uiMark>[0];
type Card = { id: string; key: string; title: string };

/** The latest answered round of this question, or of the question it replaced: what a review of the fix starts from. */
function previousRound(db: Database, question: TaskQuestion) {
  const answered = (source: TaskQuestion) => [...source.history, source].reverse().find(state => state.answeredBy);
  let source = question, round = answered(question);
  if (!round && question.supersedes) {
    const row = db.prepare<[string], { payload: string }>("SELECT payload FROM task_questions WHERE id=?").get(question.supersedes);
    if (row) { source = questionSchema.parse(JSON.parse(row.payload)); round = answered(source); }
  }
  if (!round) return null;
  const { selectedOptionIds, options } = round;
  return {
    questionId: source.id, revision: round.revision,
    answer: options.filter(option => selectedOptionIds.includes(option.id)).map(option => option.label).join("; "),
    remarks: round.answerText ?? null, answeredBy: round.answeredBy,
    mockupAttachmentId: uiMark(db, source.id, round.revision)?.attachmentId ?? null,
  };
}

export function uiOracleText(db: Database, card: Card, question: TaskQuestion, mode: "test" | "autonomous"): string {
  const attachmentId = uiMark(db, question.id, question.revision)?.attachmentId;
  return UI_ORACLE_PREFIX + JSON.stringify({
    cardId: card.id, cardKey: card.key, cardTitle: card.title, questionId: question.id, revision: question.revision, askedByThread: question.askedByThread ?? null, mode,
    kind: question.kind ?? "decision", prompt: question.prompt, steps: question.steps, selectionMode: question.mode, allowOther: question.allowOther,
    options: question.options.map(o => ({ id: o.id, label: o.label, recommended: o.recommended ?? false })),
    mockup: (attachmentId && mockupFile(db, card.id, attachmentId)) || null,
    previous: previousRound(db, question),
    answerInstructions: mode === "autonomous" ? UI_ORACLE_ANSWER_INSTRUCTIONS : null,
  });
}
