import { assertNoSecrets } from "../shared/secret-guard";

/**
 * The credential classes of the board checker that vets an export before it is committed (its `SECRET_PATTERNS`, `AWS_KEY_ID`, `AWS_SECRET`
 * and `JWT_CANDIDATE`), ported one for one. The Work Board guard misses several of them: a distinctive prefix inside a word (`prefix_ghp_…`),
 * the `sk-admin-` class, a 40-character AWS secret candidate, a JWT whose header decodes to an object with `alg`, a generic `password:` / `token=`
 * / `api_key:` assignment, and an AWS secret key longer than 40 characters. Applied to staffing values only; text of older cards is out of scope.
 */
const PATTERNS: readonly (readonly [string, RegExp])[] = [
  ["github-token", /gh[oprsu]_[A-Za-z0-9]{36,}/],
  ["github-pat", /github_pat_[A-Za-z0-9_]{22,}/],
  ["private-key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ["slack-token", /xox[abprs]-[A-Za-z0-9-]{10,}/],
  ["google-api-key", /AIza[0-9A-Za-z_-]{35}/],
  ["anthropic-key", /sk-ant-[A-Za-z0-9_-]{20,}/],
  ["openai-key", /sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|(?<![A-Za-z0-9])sk-(?!ant-|proj-|svcacct-|admin-)[A-Za-z0-9_-]{20,}/],
  ["aws-secret-key", /(?:aws[_ -]?)?secret[_ -]?(?:access[_ -]?)?key["']?\s*[:=]\s*["']?[A-Za-z0-9/+]{40}/i],
  ["generic-credential", /(password|secret|token|api[_-]?key)\s*[:=]\s*(?![^\s[\]]{0,11}\]\(https?:\/\/)\S{12,}/i],
];
export const AWS_KEY_ID = /(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/;
/** A 40-character token a secret key could be; the checker only fails it together with an AWS key id elsewhere in the same record. */
export const AWS_SECRET = /(?<![A-Za-z0-9/+])[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=])/;
const JWT_CANDIDATE = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{4,})\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{16,}/g;

function isJwtHeader(segment: string): boolean {
  try {
    const header: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(segment.replace(/-/g, "+").replace(/_/g, "/"), "base64")));
    return typeof header === "object" && header !== null && !Array.isArray(header) && "alg" in header;
  } catch { return false; }
}

/** The names of every class the text trips, the checker's and the Work Board guard's. Empty means the text passes both. */
export function secretHits(text: string): string[] {
  const names = PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
  if ([...text.matchAll(JWT_CANDIDATE)].some((match) => isJwtHeader(match[1]!))) names.push("jwt");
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
