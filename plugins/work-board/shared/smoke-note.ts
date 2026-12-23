/** Where the `): ` that ends an excerpt starts: the first one that closes no parenthesis opened inside it, else the first one. */
function excerptEnd(rest: string): number {
  let depth = 0;
  for (let at = 0; at < rest.length; at++) {
    if (rest[at] === "(") depth++;
    else if (rest[at] === ")") {
      if (depth) depth--;
      else if (rest.startsWith("): ", at)) return at;
    }
  }
  return rest.indexOf("): ");
}

/**
 * The note of a check's smoke test: `Smoke test for check <id> rev N: <text>`. A note written before this format also carries
 * the first 100 characters of the prompt, in parentheses before the colon. `prompt`, that of the note's revision, places
 * the end of such an excerpt exactly; without it the separator is searched for.
 */
export function parseSmokeNote(body: string, prompt?: string): { checkId: string; revision: number; excerpt: string | null; text: string } | null {
  const head = /^Smoke test for check (\S+) rev (\d+)(: | \()/.exec(body);
  if (!head) return null;
  const note = { checkId: head[1]!, revision: Number(head[2]) };
  const rest = body.slice(head[0].length);
  if (head[3] === ": ") return { ...note, excerpt: null, text: rest };
  // An excerpt may itself hold "): ", as a Markdown link does, so the saved prompt and the full length are looked at first.
  const saved = prompt?.slice(0, 100);
  const end = saved !== undefined && rest.startsWith(`${saved}): `) ? saved.length : rest.startsWith("): ", 100) ? 100 : excerptEnd(rest);
  return end < 0 ? null : { ...note, excerpt: rest.slice(0, end), text: rest.slice(end + 3) };
}
