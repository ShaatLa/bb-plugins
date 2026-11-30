import { createHash } from "node:crypto";
import { recapText } from "../shared/plan-recap";

/** The hash that identifies what the owner confirmed: SHA-256 of the trimmed recap text. Null when the plan has no Recap section. */
export function recapHash(body: string): string | null {
  const text = recapText(body);
  return text === null ? null : createHash("sha256").update(text).digest("hex");
}
