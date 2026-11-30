import { parseHeadings } from "./plan";

/** The heading of the Recap section: a `##` heading whose text is `Recap`, in any case. */
export const RECAP_HEADING = "Recap";

/**
 * The recap text of a plan: the body of its `## Recap` section (sub-headings included), whitespace trimmed. Null when the plan has no
 * such section; an empty section is the empty string. What the owner confirms is this text, and nothing else of the plan.
 */
export function recapText(body: string): string | null {
  const headings = parseHeadings(body);
  const heading = headings.find((candidate) => candidate.level === 2 && candidate.text.toLowerCase() === RECAP_HEADING.toLowerCase());
  if (!heading) return null;
  const end = headings.find((other) => other.line > heading.line && other.level <= heading.level)?.line ?? body.split("\n").length;
  return body.split("\n").slice(heading.line + 1, end).join("\n").trim();
}
