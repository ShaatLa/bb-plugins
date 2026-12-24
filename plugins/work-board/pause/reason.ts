/** How the sweep words the reason of a wait on Oracle; `pauseReason` reads it back. A leaf module, so the migration can use it. */
export const ORACLE_WAIT = "waiting on Oracle question";

/** What a pause waited for, from its signal and the reason recorded when it began. */
export function pauseReason(signal: string, reason: string | null): "owner_question" | "manual" | "other" {
  if (signal === "manual") return "manual";
  return signal === "owner_question" && !reason?.startsWith(ORACLE_WAIT) ? "owner_question" : "other";
}
