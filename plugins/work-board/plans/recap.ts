import { createHash } from "node:crypto";
import { parseHeadings } from "../shared/plan";

/**
 * The Recap section of release 0.127.0: a `##` heading `Recap` (any case), its text up to the next heading of the same or a higher level,
 * trimmed, and the SHA-256 of that text, which is what the owner's confirmation of that release stored. Null without such a section.
 * Read only by the carry-over into the Recap field: the migration and the import of an archive older than v30. A plan body is never parsed otherwise.
 */
export function legacyRecap(body: string): { text: string; hash: string } | null {
  const headings = parseHeadings(body);
  const heading = headings.find((candidate) => candidate.level === 2 && candidate.text.toLowerCase() === "recap");
  if (!heading) return null;
  const end = headings.find((other) => other.line > heading.line && other.level <= heading.level)?.line ?? body.split("\n").length;
  const text = body.split("\n").slice(heading.line + 1, end).join("\n").trim();
  return { text, hash: createHash("sha256").update(text).digest("hex") };
}
