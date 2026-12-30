import { verdictOf } from "./check-flow";
import type { TaskQuestion } from "./contract";

/** A revision snapshot carries the question's own state, with links kept on the question. */
export function questionSnapshot(question: TaskQuestion) {
  const { id: _id, taskId: _taskId, createdAt: _createdAt, history: _history, supersedes: _supersedes, supersededBy: _supersededBy, supersededAt: _supersededAt, ...snapshot } = question;
  return snapshot;
}

/** A superseded check is closed whatever its answer: its successor is the one the owner answers. */
export function isQuestionOpen(question: Pick<TaskQuestion, "selectedOptionIds"> & { answerText?: string | null; supersededBy?: string; withdrawnAt?: string }): boolean {
  return !question.selectedOptionIds.length && !question.answerText && !question.supersededBy && !question.withdrawnAt;
}

export const OPEN_QUESTION_SQL = `COALESCE(json_array_length(q.payload, '$.selectedOptionIds'), 0) = 0
  AND COALESCE(json_extract(q.payload, '$.answerText'), '') = ''
  AND json_extract(q.payload, '$.supersededBy') IS NULL
  AND json_extract(q.payload, '$.withdrawnAt') IS NULL`;

/**
 * Open and not held back by an earlier failed check of the card (`task_question_holds`, derived from shared/check-flow.ts):
 * the questions somebody is waiting on the owner for. `OPEN_QUESTION_SQL` still decides what can be answered.
 */
export const WAITING_ON_OWNER_SQL = `${OPEN_QUESTION_SQL}
  AND NOT EXISTS (SELECT 1 FROM task_question_holds h WHERE h.question_id = q.id)`;

/** Open, and not in `held` (the ids from `checkFlow(...).held`). */
export const isWaitingOnOwner = (question: Parameters<typeof isQuestionOpen>[0] & { id: string }, held: ReadonlyMap<string, string>): boolean =>
  isQuestionOpen(question) && !held.has(question.id);

/** Refusal for any change to a superseded check; stale requests get the same redirect. */
export function supersededRefusal(question: Pick<TaskQuestion, "id" | "supersededBy">, taskKey: string): string {
  return `Question ${question.id} is superseded by ${question.supersededBy}; act on that question (\`bb work-board question list ${taskKey}\` shows its revision).`;
}

/** Trimmed, case-folded, whitespace collapsed: the only equality the duplicate-check warning uses. */
export const normalizedPrompt = (prompt: string) => prompt.trim().replace(/\s+/g, " ").toLocaleLowerCase();

const supersedeCommand = (taskKey: string, question: Pick<TaskQuestion, "id" | "revision">) =>
  `bb work-board question add ${taskKey} --kind check --supersedes ${question.id} --supersedes-revision ${question.revision} --prompt ...`;

/**
 * What to do with an existing check instead of asking a parallel one: an open check is edited, an answered one with the same
 * prompt and steps is reopened, and any changed prompt link or step is a new state that supersedes it.
 */
export function checkGuidance(taskKey: string, existing: TaskQuestion, asked: { prompt: string; steps: readonly string[] }): string {
  const at = `--question ${existing.id} --revision ${existing.revision}`;
  if (isQuestionOpen(existing)) return `It is still open: edit it with \`bb work-board question update ${taskKey} ${at}\`.`;
  const same = existing.prompt.trim() === asked.prompt.trim() && JSON.stringify(existing.steps) === JSON.stringify(asked.steps.map((step) => step.trim()));
  return same
    ? `Its prompt and steps are unchanged: reopen it with \`bb work-board question update ${taskKey} ${at} --reopen\`.`
    : `A link or step changed, so this is a new state: replace it with \`${supersedeCommand(taskKey, existing)}\`.`;
}

/** One shell word on one line: the CLI prints every line of a warning on its own, so a line break is written as \n. */
const shellWord = (value: string) => /[\r\n]/.test(value)
  ? `$'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\r/g, "\\r").replace(/\n/g, "\\n")}'`
  : `'${value.replace(/'/g, "'\\''")}'`;

/**
 * A check just added is on hold behind a rejected one, so the owner does not see it. The command removes it and asks it
 * again in the rejected check's place; it repeats everything the check was asked with.
 */
export function heldCheckWarning(
  taskKey: string,
  asked: TaskQuestion,
  holder: Pick<TaskQuestion, "id" | "revision">,
  number: number,
  input: { ui?: boolean; mockup?: string; smoke?: string },
): string {
  const labels = asked.options.map((option) => option.label);
  const recommended = asked.options.flatMap((option, index) => (option.recommended ? [index + 1] : []));
  const reason = asked.options.find((option) => option.recommendationReason)?.recommendationReason;
  const flags = [
    `--prompt ${shellWord(asked.prompt)}`,
    ...(asked.steps ?? []).map((step) => `--step ${shellWord(step)}`),
    ...(labels.join("\n") === "Approve\nReject" ? [] : labels.map((label) => `--option ${shellWord(label)}`)),
    ...(asked.mode === "multiple" ? ["--multiple"] : []),
    ...recommended.map((index) => `--recommend ${index}`),
    ...(reason ? [`--recommendation-reason ${shellWord(reason)}`] : []),
    ...(input.ui ? ["--ui"] : []),
    ...(input.mockup !== undefined ? [`--mockup ${shellWord(input.mockup)}`] : []),
    ...(input.smoke !== undefined ? [`--smoke ${shellWord(input.smoke)}`] : []),
  ];
  return `This check is on hold and the owner does not see it: check ${number} (${holder.id}, revision ${holder.revision}) on ${taskKey} was rejected and holds it. If you asked it instead of that rejected check, run this command:
bb work-board question delete ${taskKey} --question ${asked.id} --revision ${asked.revision} && bb work-board question add ${taskKey} --kind check --supersedes ${holder.id} --supersedes-revision ${holder.revision} ${flags.join(" ")}
If it checks something else, keep it: it shows once the rejected check is replaced or reopened.`;
}

/**
 * Supersession links must be reciprocal, between checks and acyclic. Pass every question of the scope the links may span:
 * one card, or a whole tracker. A link to a question on another card is refused unless `crossCard` allows it for that
 * question, and a cross-card predecessor must be a current rejection. Imports check the state they leave behind, because a
 * merge can keep a local link whose other end the archive replaced.
 */
export function assertSupersessionLinks(questions: readonly TaskQuestion[], options: { crossCard?: (question: TaskQuestion) => boolean } = {}): void {
  const byId = new Map(questions.map((question) => [question.id, question]));
  const linked = (question: TaskQuestion, other: TaskQuestion | undefined, id: string, field: "supersededBy" | "supersedes") => {
    if (!other || other[field === "supersedes" ? "supersededBy" : "supersedes"] !== question.id)
      throw new Error(`Question ${question.id} has a supersede link without its other end on the ${other && other.taskId !== question.taskId ? "linked" : "same"} card`);
    if (other.taskId === question.taskId) return;
    if (!options.crossCard?.(question) || !options.crossCard(other))
      throw new Error(`Question ${question.id} has a supersede link to ${id} on another card; question supersede links across cards require archive v31`);
    const predecessor = field === "supersededBy" ? question : other;
    if (predecessor.kind !== "check" || predecessor.withdrawnAt || verdictOf(predecessor) !== "problem")
      throw new Error(`Question ${predecessor.id} has a supersede link to another card but is not a rejected check`);
  };
  for (const question of questions) {
    if (question.supersedes) linked(question, byId.get(question.supersedes), question.supersedes, "supersedes");
    if (question.supersededBy) linked(question, byId.get(question.supersededBy), question.supersededBy, "supersededBy");
    if ((question.supersedes || question.supersededBy) && question.kind !== "check")
      throw new Error(`Question ${question.id} is linked by a supersede but is not a check`);
    const seen = new Set<string>();
    for (let at: TaskQuestion | undefined = question; at?.supersededBy; at = byId.get(at.supersededBy)) {
      if (seen.has(at.id)) throw new Error(`Question ${question.id} is in a supersede cycle`);
      seen.add(at.id);
    }
  }
}

// The target may hold one level of parentheses, as the task panel renders it (`/docs/a(b)/end`).
export const MARKDOWN_LINK = /\]\(\s*<?((?:[^()\s<>]|\([^()\s<>]*\))+)>?(?:\s+"[^"]*")?\s*\)/g;
const BARE_URL = /\bhttps?:\/\/[^\s<>()\]]+/g;

/** Distinct link targets in a question's prompt and steps: Markdown link targets and bare web URLs. */
export function questionLinks(prompt: string, steps: readonly string[]): string[] {
  const links = new Set<string>();
  for (const text of [prompt, ...steps]) {
    for (const match of text.matchAll(MARKDOWN_LINK)) links.add(match[1]!);
    // Bare URLs outside Markdown links; a link's own target is already counted above.
    for (const match of text.replace(MARKDOWN_LINK, "]()").matchAll(BARE_URL)) links.add(match[0].replace(/[.,;:!?]+$/, ""));
  }
  return [...links];
}

export const QUESTION_SPLIT_HINT =
  'A multi-part acceptance is several --kind check questions, each asking one check with its own link, e.g. bb work-board question add EXA-1 --kind check --prompt "Does [the empty state](https://example.com/a) look right?" and a second question for the next state.';

/** One question asks one decision or one check with at most one link, across the prompt and every step. */
export function assertQuestionShape(prompt: string, steps: readonly string[]): void {
  const links = questionLinks(prompt, steps);
  if (links.length > 1)
    throw new Error(`A question may carry at most one link across its prompt and steps; this one has ${links.length}. ${QUESTION_SPLIT_HINT}`);
}

/**
 * Reopening asks the same thing again. For an answered check the ordered steps and the prompt's links must stay exactly the
 * same: any change is a new state, which supersedes the check. A decision may not gain steps or links; a changed decision is
 * a fresh decision question, since only checks can be superseded.
 */
export function assertReopenKeepsScope(previous: TaskQuestion, next: { prompt: string; steps: readonly string[] }, taskKey: string): void {
  if (previous.kind === "check") {
    const trimmed = (steps: readonly string[]) => JSON.stringify(steps.map((step) => step.trim()));
    const stepsChanged = trimmed(previous.steps) !== trimmed(next.steps);
    if (stepsChanged || JSON.stringify(questionLinks(previous.prompt, [])) !== JSON.stringify(questionLinks(next.prompt, [])))
      throw new Error(`Reopening an answered check asks the same check again, with the same steps and prompt link; its ${stepsChanged ? "steps" : "prompt link"} changed, so this is a new state. Replace it: \`${supersedeCommand(taskKey, previous)}\` with the new prompt and steps. ${QUESTION_SPLIT_HINT}`);
    return;
  }
  const before = new Set(questionLinks(previous.prompt, previous.steps));
  const added = questionLinks(next.prompt, next.steps).filter((link) => !before.has(link));
  if (next.steps.length > previous.steps.length || added.length)
    throw new Error(`Reopening an answered decision asks the same thing again; it cannot add ${added.length ? "links" : "steps"} the answered revision did not have. Ask the changed decision as a fresh decision question: \`bb work-board question add ${taskKey} --kind decision --prompt ... --option ...\`.`);
}

const PLAN_LINK = /\/plugins\/work-board\/work-board\/task\/[^/\s)]+\/plan(?![\w-])/;
// Match approval of the plan itself, not unrelated approval and planning in the same sentence.
const PLAN_APPROVAL = [
  /\b(?:accept|approve|confirm|sign[ -]?off on)\s+(?:of\s+)?(?:(?!(?:from|to|in|without|outside|after|before)\s)[\w-]+\s+){0,5}plan\b(?!\s+limit\b)/i,
  /\bplan\s+(?:(?:is|was|be|been|should be|can be)\s+)(?:accepted|approved|confirmed|signed off)\s*\?/i,
  /\b(?:is|was)\s+(?:(?:the|this|our|my|current|new|updated|proposed)\s+)*plan\s+(?:accepted|approved|confirmed|signed off)\s*\?/i,
  /(?<![а-яё])(?:одобр(?:ить|и(?:те|м|шь|т)|я(?:ю|ем|ете|ешь|ет|ют))|соглас(?:овать|у(?:ю|ем|ете|ешь|ет|ют))|утвержд(?:ать|а(?:ю|ем|ете|ешь|ет|ют))|утверд(?:ить|ите|им|ишь|ит|ят)|подтвержд(?:ать|а(?:ю|ем|ете|ешь|ет|ют))|подтверд(?:ить|ите|им|ишь|ит|ят)|приним(?:ать|а(?:ю|ем|ете|ешь|ет|ют))|принять)(?:\s+ли(?:\s+вы)?)?\s+(?:(?!(?:от|вне|без|в|из|для|по|до|после)\s)[а-яё\d]+\s+){0,3}план(?:а)?(?![а-яё])/iu,
  /(?<![а-яё])согласн(?:ы|а|ен)\s+(?:ли\s+вы\s+)?с\s+(?:[а-яё\d]+\s+){0,3}планом(?![а-яё])/iu,
  /(?<![а-яё])план\s+(?:ли\s+вы\s+)?(?:одобр(?:я(?:ете|ешь|ем|ет|ют)|ите|им)|согласу(?:ете|ешь|ем|ет|ют)|утвержда(?:ете|ешь|ем|ет|ют)|подтвержда(?:ете|ешь|ем|ет|ют)|принима(?:ете|ешь|ем|ет|ют))(?![а-яё])/iu,
  /(?<![а-яё])план(?![а-яё])[^.?!\n]{0,40}\s(?:одобря|согласу|утвержда|подтвержда|принима)(?:ете|ешь|ем)\s*\?/iu,
  /(?<![а-яё])план\s+(?:(?:уже|можно|нужно|следует)\s+)?(?:одобрен|согласован|утвержд[её]н|подтвержд[её]н|принят)\s*\?/iu,
  /(?<![а-яё])план\s+(?:можно|нужно|следует)\s+(?:одобрить|согласовать|утвердить|подтвердить|принять)(?![а-яё])/iu,
];

/**
 * The plan's own review replaces "do you accept the plan?" questions. A question that links a task plan is refused;
 * on a task that has a plan, so is one that asks to accept or approve a plan.
 */
export function assertNotPlanApproval(prompt: string, steps: readonly string[], taskKey: string, taskHasPlan: boolean): void {
  const text = [prompt, ...steps].join("\n");
  if (PLAN_LINK.test(text) || (taskHasPlan && PLAN_APPROVAL.some((pattern) => pattern.test(text))))
    throw new Error(`Plan approval is not an owner question: run \`bb work-board plan submit ${taskKey} --reviewer <reviewer thread, or owner only when the user asked to approve the plan>\` and wait. The reviewer approves the plan or sends notes, and you get a message either way. If the question is not about plan approval, rephrase it and put the context in a comment.`);
}

export const STEP_SPLIT_HINT =
  'One --step is one action or one observation: split it into separate --step values, in order, e.g. --step "Press Retry" --step "Close the message" --step "Check that the list reloads".';

// A new sentence starts after . ! ? or … and whitespace, with a capital letter, a quote or a digit.
const SENTENCE_BREAK = /[.!?…]["»”)]?\s+(?=["«“(]?[A-ZА-ЯЁ0-9])/u;
// Common abbreviations end in a dot without ending the sentence.
const ABBREVIATION = /\b(?:e\.g|i\.e|etc|vs|т\.е|т\.к|т\.д|т\.п|напр|см|стр)\.$/i;

/** A step that matches an unused kept step is untouched; each kept entry covers one occurrence, so a duplicate of a legacy step is new. */
function keptMatcher(kept: readonly string[]): (step: string) => boolean {
  const unused = [...kept];
  return (step) => {
    const at = unused.indexOf(step);
    if (at < 0) return false;
    unused.splice(at, 1);
    return true;
  };
}

/** Each "How to check" step is a single sentence; several sentences are several steps. Steps in `kept` are not checked, once each. */
export function assertStepsAtomic(steps: readonly string[], kept: readonly string[] = []): void {
  const isKept = keptMatcher(kept);
  steps.forEach((step, index) => {
    if (isKept(step)) return;
    const parts = step.trim().split(SENTENCE_BREAK);
    let sentences = 1;
    for (let i = 0; i < parts.length - 1; i++) if (!ABBREVIATION.test(parts[i]!.trim())) sentences++;
    if (sentences > 1)
      throw new Error(`Step ${index + 1} has ${sentences} sentences ("${step.slice(0, 80)}${step.length > 80 ? "…" : ""}"). ${STEP_SPLIT_HINT}`);
  });
}

const ACTION = String.raw`(?:press|click|tap|open|close|select|choose|type|enter|scroll|drag|wait|check|verify|confirm|go|switch|reload|нажм|нажи|закро|закры|откро|откры|выбер|выбра|введ|введ|прокру|перетащ|подожд|дожд|провер|убед|перейд|переключ|обнов)`;
// Actions chained inside one sentence: "then", or a comma or "and" followed by another action verb.
const CHAINED = new RegExp(String.raw`\b(?:then|after that|afterwards)\b|(?<!\p{L})(?:затем|потом|после чего)(?!\p{L})|,\s*(?:and\s+|и\s+)?${ACTION}|\s(?:and|и)\s+${ACTION}`, "iu");

/** Each new or changed step is one action: a step that chains actions ("then", or a comma or "and" before another verb) is refused. Steps in `kept` are not checked, once each. */
export function assertStepsSingleAction(steps: readonly string[], kept: readonly string[] = []): void {
  const isKept = keptMatcher(kept);
  const numbers = steps.flatMap((step, index) => (!isKept(step) && CHAINED.test(step) ? [index + 1] : []));
  if (numbers.length)
    throw new Error(`Step${numbers.length > 1 ? "s" : ""} ${numbers.join(", ")} may join several actions ("then", or a comma or "and" before another action). Nothing was saved. ${STEP_SPLIT_HINT}`);
}
