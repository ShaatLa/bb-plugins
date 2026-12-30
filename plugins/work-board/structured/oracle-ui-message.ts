import { isMockupLink, mockupSource, uiMark } from "../db/oracle-routes";
import { questionSchema, type TaskQuestion } from "../shared/contract";
import { ORACLE_ANSWER_TOOL, ORACLE_HEADER } from "./oracle-batch";

/**
 * The UI Oracle's message: one question revision per message, never merged with another. The decision Oracle's format is separate and
 * unchanged.
 */
export const UI_ORACLE_PREFIX = `${ORACLE_HEADER}[work-board:ui-oracle-question:v1]\n`;
const answerInstructions = (open: string) => `${open} Then call ${ORACLE_ANSWER_TOOL} with cardId, questionId and revision from this message. For a check, give exactly one option ID in selectedOptionIds; a Reject needs your remarks in answerText. For a decision, supply selectedOptionIds using the option IDs shown, answerText, or both for a multiple-choice question. If you cannot open the mockup or data is missing, supply cannotDecide: true to return it to the owner; you may include selectedOptionIds and/or answerText as an opinion. With answerText alone it records the reason. That is not a rejection. To revise your own answer, use the revision returned by the tool. If the tool rejects the request, stop and read its error. Do not retry an old revision.`;
export const UI_ORACLE_ANSWER_INSTRUCTIONS = answerInstructions("Open the mockup with `bb work-board attachment get <mockup.attachmentId> --out <path>`.");
export const UI_ORACLE_LINK_ANSWER_INSTRUCTIONS = answerInstructions("Open the mockup at mockup.url yourself; a server that is off or a page that asks to sign in means you cannot open it.");
const opinionInstructions = (open: string) => `${open} Then call ${ORACLE_ANSWER_TOOL} with cardId, questionId and revision from this message. Give the chosen option ID or IDs in selectedOptionIds and explain your opinion in answerText; a check takes exactly one option. If you cannot decide, supply cannotDecide: true and explain why in answerText. Your opinion is shown to the owner and does not answer the question. If the tool rejects the request, stop and read its error. Do not retry an old revision.`;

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
  const mockup = uiMark(db, source.id, round.revision)?.mockup ?? null;
  return {
    questionId: source.id, revision: round.revision,
    answer: options.filter(option => selectedOptionIds.includes(option.id)).map(option => option.label).join("; "),
    remarks: round.answerText ?? null, answeredBy: round.answeredBy,
    ...(mockup && isMockupLink(mockup) ? { mockupAttachmentId: null, mockupUrl: mockup } : { mockupAttachmentId: mockup }),
  };
}

export function uiOracleText(db: Database, card: Card, question: TaskQuestion, mode: "test" | "autonomous"): string {
  const ref = uiMark(db, question.id, question.revision)?.mockup;
  const mockup = (ref && mockupSource(db, card.id, ref)) || null;
  return UI_ORACLE_PREFIX + JSON.stringify({
    cardId: card.id, cardKey: card.key, cardTitle: card.title, questionId: question.id, revision: question.revision, askedByThread: question.askedByThread ?? null, mode,
    kind: question.kind ?? "decision", prompt: question.prompt, steps: question.steps, selectionMode: question.mode, allowOther: question.allowOther,
    options: question.options.map(o => ({ id: o.id, label: o.label, recommended: o.recommended ?? false })),
    mockup,
    previous: previousRound(db, question),
    answerInstructions: mode === "autonomous" ? (mockup && "url" in mockup ? UI_ORACLE_LINK_ANSWER_INSTRUCTIONS : UI_ORACLE_ANSWER_INSTRUCTIONS) : opinionInstructions(mockup && "url" in mockup ? "Open the mockup at mockup.url yourself; a server that is off or a page that asks to sign in means you cannot open it." : "Open the mockup with `bb work-board attachment get <mockup.attachmentId> --out <path>`."),
  });
}
