/**
 * The credential classes of the board snapshot checker (`.board/check.py`: `SECRET_PATTERNS`, `AWS_KEY_ID`, `AWS_SECRET`, `JWT_CANDIDATE`,
 * `is_jwt_header`), ported so the write-time guard refuses at least what the export would stop on. The checker is Python, whose `re` and `json`
 * differ from JavaScript's, so the port spells those differences out; `checker-corpus.test.ts` holds literal verdicts of the pinned checker.
 */
// Python's `\s` on str: NEL and the four information separators are whitespace, U+FEFF is not (the reverse of JavaScript's `\s`).
const WS = "\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
// `(?i)` in Python also folds these four non-ASCII letters onto i, s and k, in literals and inside `[A-Za-z]`.
const FOLDS: Record<string, string> = { i: "iI\\u0130\\u0131", s: "sS\\u017f", k: "kK\\u212a" };
const word = (text: string): string => [...text].map((c) => (/[a-z]/.test(c) ? `[${FOLDS[c] ?? c + c.toUpperCase()}]` : c)).join("");
const ALNUM_CI = "A-Za-z0-9/+\\u0130\\u0131\\u017f\\u212a";
const make = (source: string): RegExp => new RegExp(source, "u");

const GENERIC = make(
  `(?:${["password", "secret", "token"].map(word).join("|")}|${word("api")}[_-]?${word("key")})[${WS}]*[:=][${WS}]*` +
    `(?![^${WS}\\[\\]]{0,11}\\]\\(${word("http")}${word("s")}?://)[^${WS}]{12,}`,
);
const AWS_LABEL = make(
  `(?:${word("aws")}[_ -]?)?${word("secret")}[_ -]?(?:${word("access")}[_ -]?)?${word("key")}["']?[${WS}]*[:=][${WS}]*["']?[${ALNUM_CI}]{40}`,
);
const PATTERNS: readonly (readonly [string, RegExp])[] = [
  ["github-token", /gh[oprsu]_[A-Za-z0-9]{36,}/u],
  ["github-pat", /github_pat_[A-Za-z0-9_]{22,}/u],
  ["private-key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/u],
  ["slack-token", /xox[abprs]-[A-Za-z0-9-]{10,}/u],
  ["google-api-key", /AIza[0-9A-Za-z_-]{35}/u],
  ["anthropic-key", /sk-ant-[A-Za-z0-9_-]{20,}/u],
  ["openai-key", /sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|(?<![A-Za-z0-9])sk-(?!ant-|proj-|svcacct-|admin-)[A-Za-z0-9_-]{20,}/u],
  ["aws-secret-key", AWS_LABEL],
  ["generic-credential", GENERIC],
];
export const AWS_KEY_ID = /(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/u;
export const AWS_SECRET = /(?<![A-Za-z0-9/+])[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=])/u;
const JWT_CANDIDATE = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{4,})\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{16,}/gu;

/** The top-level keys of a JSON object text as Python's `json.loads` reads it (it accepts NaN, Infinity and -Infinity as bare values), or null. */
function pythonJsonObjectKeys(text: string): Set<string> | null {
  let at = 0;
  const skip = () => { while (at < text.length && " \t\n\r".includes(text[at]!)) at++; };
  const literal = (word: string) => text.startsWith(word, at) && (at += word.length) > 0;
  const string = (): string | null => {
    if (text[at] !== '"') return null;
    const start = ++at;
    while (at < text.length && text[at] !== '"') {
      if (text.charCodeAt(at) < 0x20) return null;
      if (text[at] === "\\") {
        const escape = text[at + 1];
        if (escape === "u" ? !/^[0-9a-fA-F]{4}$/.test(text.slice(at + 2, at + 6)) : !(escape && '"\\/bfnrt'.includes(escape))) return null;
        at += escape === "u" ? 6 : 2;
      } else at++;
    }
    if (text[at] !== '"') return null;
    return JSON.parse(text.slice(start - 1, ++at)) as string;
  };
  const value = (): boolean => {
    skip();
    const c = text[at];
    if (c === "{") {
      at++; skip();
      if (text[at] === "}") { at++; return true; }
      for (;;) {
        skip();
        if (string() === null) return false;
        skip();
        if (text[at++] !== ":" || !value()) return false;
        skip();
        const next = text[at++];
        if (next === "}") return true;
        if (next !== ",") return false;
      }
    }
    if (c === "[") {
      at++; skip();
      if (text[at] === "]") { at++; return true; }
      for (;;) {
        if (!value()) return false;
        skip();
        const next = text[at++];
        if (next === "]") return true;
        if (next !== ",") return false;
      }
    }
    if (c === '"') return string() !== null;
    if (literal("true") || literal("false") || literal("null") || literal("NaN") || literal("Infinity") || literal("-Infinity")) return true;
    const number = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?/.exec(text.slice(at));
    if (!number) return false;
    at += number[0].length;
    return true;
  };
  skip();
  if (text[at] !== "{") return null;
  // Top-level keys are read by a second pass over the same grammar, so a malformed text yields null above.
  const keys = new Set<string>();
  const start = at;
  if (!value()) return null;
  skip();
  if (at !== text.length) return null;
  at = start + 1; skip();
  while (text[at] !== "}") {
    skip();
    keys.add(string()!);
    skip(); at++; value(); skip();
    if (text[at] === ",") at++;
  }
  return keys;
}

/** The checker's `is_jwt_header`: urlsafe base64 padded the Python way, strict UTF-8, a JSON object with an `alg` key. */
function isJwtHeader(segment: string): boolean {
  if (segment.length % 4 === 1) return false;
  let source: string;
  try {
    const base64 = segment.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(segment.length / 4) * 4, "=");
    const decoded = atob(base64);
    source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(decoded, char => char.charCodeAt(0)));
  } catch { return false; }
  return pythonJsonObjectKeys(source)?.has("alg") ?? false;
}

/** The checker's class names for every credential pattern the text trips. The AWS key id rule is separate: see `AWS_KEY_ID`. */
export function checkerHits(text: string): string[] {
  const hits = PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
  if ([...text.matchAll(JWT_CANDIDATE)].some((match) => isJwtHeader(match[1]!))) hits.push("jwt");
  return hits;
}
