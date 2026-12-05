import { analyzeRecapBlocks, recapBlockType, recapWords } from "../shared/recap-diff";

/** An insertion, deletion or replacement of at most one word is an isolated edit. */
function isolatedWordEdit(old: string[], current: string[]): boolean {
  let start = 0;
  while (start < old.length && start < current.length && old[start] === current[start]) start++;
  let oldEnd = old.length, currentEnd = current.length;
  while (oldEnd > start && currentEnd > start && old[oldEnd - 1] === current[currentEnd - 1]) { oldEnd--; currentEnd--; }
  return oldEnd - start <= 1 && currentEnd - start <= 1;
}

/** An advisory only: its analysis is based on the same held pair shown to the owner. */
export function recapRewriteWarning(before: string, after: string, baselineRevision: number, revision: number) {
  if (before.replace(/\s+/gu, " ").trim() === after.replace(/\s+/gu, " ").trim()) return undefined;
  const analysis = analyzeRecapBlocks(before, after);
  if (analysis.budgetExhausted) return undefined;
  const wordCounts = analysis.after.map((block) => recapWords(block.text).length);
  const totalWords = wordCounts.reduce((sum, count) => sum + count, 0);
  if (!totalWords) return undefined;
  let unchangedWords = 0;
  const paragraphs: number[] = [];
  const paragraphPositions: number[] = [];
  let position = 0;
  for (const block of analysis.after) paragraphPositions.push(recapBlockType(block.text) === "paragraph" ? ++position : 0);
  for (const match of analysis.matches) {
    const old = analysis.before[match.oldIndex]!;
    const current = analysis.after[match.newIndex]!;
    if (old.text === current.text) {
      unchangedWords += wordCounts[match.newIndex]!;
      continue;
    }
    if (match.exact || recapBlockType(current.text) !== "paragraph") continue;
    const oldWords = recapWords(old.text), newWords = recapWords(current.text);
    if (isolatedWordEdit(oldWords, newWords)) continue;
    const oldCount = oldWords.length;
    const newCount = newWords.length;
    const shared = Math.round(match.score * (oldCount + newCount) / 2);
    if (shared >= 6 && match.score >= 0.75) paragraphs.push(paragraphPositions[match.newIndex]!);
  }
  if (!paragraphs.length) return undefined;
  return {
    baselineRevision,
    revision,
    changedWordPercent: Math.round(100 * (totalWords - unchangedWords) / totalWords),
    paragraphs: paragraphs.slice(0, 5),
    additionalParagraphCount: Math.max(0, paragraphs.length - 5),
  };
}
