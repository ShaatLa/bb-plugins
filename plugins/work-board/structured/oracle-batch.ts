/**
 * The wire format of Oracle messages, single question or batch, as a pure codec.
 *
 * One block is the v1 marker line followed by one compact JSON object on one line. A message is the plugin header, a blank line,
 * and the blocks joined by one blank line, with no newline at the end. JSON.stringify escapes every newline of the prompt and
 * the answer fields, so a literal LF never appears inside a block and the layout can be split without ambiguity.
 */
import { questionSchema } from "../shared/contract";

export const ORACLE_HEADER = "[bb message from plugin:work-board]\n\n";
export const ORACLE_MARKER_LINE = "[work-board:oracle-question:v1]\n";
/** What every Oracle message starts with, singleton or batch; the generic notice writers refuse to merge into anything that does. */
export const ORACLE_PREFIX = ORACLE_HEADER + ORACLE_MARKER_LINE;
/** Between two blocks: one blank line, then the next block's marker line. */
export const ORACLE_BLOCK_SEPARATOR = "\n\n" + ORACLE_MARKER_LINE;

export const ORACLE_ANSWER_TOOL = "work_board_answer_oracle_question";
const LEGACY_ORACLE_ANSWER_INSTRUCTIONS = `Call ${ORACLE_ANSWER_TOOL} with cardId, questionId and revision from this message. Supply selectedOptionIds using the option IDs shown, answerText, or both for a multiple-choice question. If you cannot decide, supply cannotDecide: true instead. To revise your own answer, use the revision returned by the tool. If the tool rejects the request, stop and read its error. Do not retry an old revision.`;
export const ORACLE_ANSWER_INSTRUCTIONS = `Call ${ORACLE_ANSWER_TOOL} with cardId, questionId and revision from this message. For a single-choice decision, give one option ID in selectedOptionIds and optionally explain it in answerText. For a multiple-choice question, give selectedOptionIds, answerText, or both. If you cannot decide, supply cannotDecide: true and explain why in answerText; include your preferred option in selectedOptionIds if you have one. To revise your own answer, use the revision returned by the tool. If the tool rejects the request, stop and read its error. Do not retry an old revision.`;
export const ORACLE_OPINION_INSTRUCTIONS = `Call ${ORACLE_ANSWER_TOOL} with cardId, questionId and revision from this message. Give your chosen option IDs in selectedOptionIds and explain your opinion in answerText. If you cannot decide, supply cannotDecide: true and explain why in answerText. Your opinion is shown to the owner and does not answer the question. If the tool rejects the request, stop and read its error. Do not retry an old revision.`;
export const ORACLE_CHECK_OPINION_INSTRUCTIONS = ORACLE_OPINION_INSTRUCTIONS + " Do not enter the live product. If the check requires it, say you cannot decide and explain why.";

/** The fields of one v1 block: exactly these, no others. A block written by this plugin is the compact JSON.stringify of them. */
const BLOCK_KEYS = ["cardId", "cardKey", "cardTitle", "questionId", "revision", "askedByThread", "mode", "prompt", "steps", "selectionMode", "allowOther", "options", "answerInstructions"];
const OPTION_KEYS = ["id", "label", "recommended"];
const sameKeys = (value: object, keys: readonly string[]) => { const own = Object.keys(value); return own.length === keys.length && keys.every(key => own.includes(key)); };

export type OracleBlock = { cardId: string; questionId: string; revision: number; mode: "test" | "autonomous"; json: string };

const isString = (value: unknown): value is string => typeof value === "string";

/**
 * One block's JSON, all-or-nothing: a row with an unknown or half-valid block is never edited. The text must be exactly what the plugin
 * writes, so any stray whitespace, raw control character, unknown field or unexpected value makes the whole message unrecognized.
 * The question fields are read back through the saved-question schema itself (saved ULIDs for the card, question and option IDs, a
 * positive revision, the prompt, step, option and selection limits), so what Work Board would refuse to save is never a block.
 */
function parseBlock(json: string): OracleBlock | undefined {
  if (/[\r\n]/.test(json)) return undefined;
  let value: unknown;
  try { value = JSON.parse(json); } catch { return undefined; }
  if (typeof value !== "object" || value === null || Array.isArray(value) || !sameKeys(value, BLOCK_KEYS)) return undefined;
  if (JSON.stringify(value) !== json) return undefined;
  const v = value as Record<string, unknown>;
  const mode = v.mode;
  if (mode !== "test" && mode !== "autonomous") return undefined;
  if (!isString(v.cardKey) || !isString(v.cardTitle) || !Number.isSafeInteger(v.revision)) return undefined;
  // Recognize older test copies as well as messages written by this version.
  if (mode === "autonomous" ? v.answerInstructions !== ORACLE_ANSWER_INSTRUCTIONS && v.answerInstructions !== LEGACY_ORACLE_ANSWER_INSTRUCTIONS : v.answerInstructions !== ORACLE_OPINION_INSTRUCTIONS && v.answerInstructions !== ORACLE_CHECK_OPINION_INSTRUCTIONS && v.answerInstructions !== null) return undefined;
  if (!Array.isArray(v.options)) return undefined;
  for (const option of v.options) {
    if (typeof option !== "object" || option === null || Array.isArray(option) || !sameKeys(option, OPTION_KEYS) || typeof (option as Record<string, unknown>).recommended !== "boolean") return undefined;
  }
  const saved = questionSchema.safeParse({
    id: v.questionId, taskId: v.cardId, createdAt: "", updatedAt: "", kind: "decision", askedByThread: v.askedByThread,
    prompt: v.prompt, steps: v.steps, mode: v.selectionMode, options: v.options, allowOther: v.allowOther,
    selectedOptionIds: [], answeredBy: null, revision: v.revision,
  });
  if (!saved.success) return undefined;
  // The schema trims text; a block is the saved, already trimmed question, never a variant of it.
  const question = saved.data;
  if (question.prompt !== v.prompt || JSON.stringify(question.steps) !== JSON.stringify(v.steps) || question.options.some((option, index) => option.label !== (v.options as Array<{ label: unknown }>)[index]!.label)) return undefined;
  return { cardId: question.taskId, questionId: question.id, revision: question.revision, mode, json };
}

/**
 * The blocks of one whole message, or undefined unless the entire text is a valid envelope: the exact prefix, blocks joined only by
 * the block separator, no trailing text, one card and one mode throughout, and every question ID once.
 */
export function parseOracleEnvelope(text: string): OracleBlock[] | undefined {
  if (!text.startsWith(ORACLE_PREFIX)) return undefined;
  const blocks: OracleBlock[] = [];
  for (const json of text.slice(ORACLE_PREFIX.length).split(ORACLE_BLOCK_SEPARATOR)) {
    const block = parseBlock(json);
    if (!block) return undefined;
    blocks.push(block);
  }
  const first = blocks[0]!;
  const ids = new Set<string>();
  for (const block of blocks) {
    if (block.cardId !== first.cardId || block.mode !== first.mode || ids.has(block.questionId)) return undefined;
    ids.add(block.questionId);
  }
  return blocks;
}

export const serializeOracleEnvelope = (blocks: readonly OracleBlock[]): string => ORACLE_PREFIX + blocks.map(block => block.json).join(ORACLE_BLOCK_SEPARATOR);

export type OracleMerge =
  /** The question is new to this message: its block goes last. */
  | { kind: "append"; text: string }
  /** A lower revision of the same question is in the message: the new block takes its slot. */
  | { kind: "replace"; text: string }
  /** The message already holds what makes this copy redundant: nothing may be written, and nothing is sent. */
  | { kind: "covered" }
  /** The message holds this question in a form that does not cover the copy (autonomous only): it stays as it is and the copy goes as its own message. */
  | { kind: "apart" };

/**
 * Merges the incoming block into a queued message's blocks, carrying every other block forward byte for byte. A test copy is covered by any
 * equal or newer revision of its question. An autonomous copy is the live, answerable revision, so only the identical block of that same
 * revision covers it; a newer revision or other bytes at the same revision leave the message alone and the copy goes apart.
 */
export function mergeOracleBlock(existing: readonly OracleBlock[], incoming: OracleBlock): OracleMerge | undefined {
  const first = existing[0];
  if (!first || first.cardId !== incoming.cardId || first.mode !== incoming.mode) return undefined;
  const at = existing.findIndex(block => block.questionId === incoming.questionId);
  if (at < 0) return { kind: "append", text: serializeOracleEnvelope([...existing, incoming]) };
  const held = existing[at]!;
  if (incoming.mode === "autonomous" && held.revision >= incoming.revision) return held.revision === incoming.revision && held.json === incoming.json ? { kind: "covered" } : { kind: "apart" };
  if (held.revision >= incoming.revision) return { kind: "covered" };
  return { kind: "replace", text: serializeOracleEnvelope(existing.map((block, index) => index === at ? incoming : block)) };
}
