import { assertNoSecrets } from "../../shared/secret-guard";

import { AWS_KEY_ID, AWS_SECRET, checkerHits } from "../../shared/checker-secrets";
export { AWS_KEY_ID, AWS_SECRET } from "../../shared/checker-secrets";

export function secretHits(text: string): string[] {
  const names = checkerHits(text);
  try { assertNoSecrets(text, "text"); } catch { names.push("work-board-guard"); }
  return names;
}

/** Whether a free text may be written to, or exported from, staffing: no credential class, and no AWS key id (it fails the whole record next to any 40-character token). */
export const isSafeText = (text: string): boolean => secretHits(text).length === 0 && !AWS_KEY_ID.test(text);

/** What an export writes where a stored text does not pass: a fixed sentence, never the text. */
export const WITHHELD = "[withheld: the text matched the archive secret check]";
export const safeText = (text: string): string => (isSafeText(text) ? text : WITHHELD);

/** The write-time guard for an authored staffing text: refuses it with the class name, never echoing the text. */
export function assertSafeText(text: string | undefined, field: string): void {
  if (text === undefined) return;
  const hits = secretHits(text);
  if (hits.length) throw new Error(`Cannot save ${field}: detected ${hits[0]}. Remove the secret and retry.`);
  if (AWS_KEY_ID.test(text)) throw new Error(`Cannot save ${field}: detected aws-access-key. Remove the secret and retry.`);
}

/** The checker's whole-record rule over a set of strings: an AWS key id in one and a 40-character AWS secret candidate in any. */
export function awsPairHit(texts: readonly string[]): boolean {
  return texts.some((text) => AWS_KEY_ID.test(text)) && texts.some((text) => AWS_SECRET.test(text));
}
