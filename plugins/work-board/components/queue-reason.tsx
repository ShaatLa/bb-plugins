import type { ReactNode } from "react";

/** How the queue window says why a card is not started. Only the window rewords: `bb work-board queue` prints the server's `detail`. */
export type ReasonKind = "run" | "wait" | "link" | "ask" | "bad";

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function queueReason(waiting: { reason: string; detail: string; cap?: boolean | undefined }, next: boolean): { kind: ReasonKind; text: string } {
  const { reason, cap } = waiting;
  const detail = waiting.detail.replace(/^not started automatically: /, "");
  const prefix = next ? "Next. " : "";
  if (/the card waits for (an owner |a )?decision/.test(detail)) return { kind: "ask", text: "Waits for your answer" };
  if (reason === "project_limit" && cap) return { kind: "wait", text: `Waits for a card to finish: ${detail.replace(/^project started-card cap: /, "")}` };
  if (reason === "project_limit") return { kind: "wait", text: `${prefix}Waits for a free place: ${detail.replace(/^project active-card limit: /, "").replace(" slots in use", " taken")}` };

  if (reason === "auto_reconcile") return { kind: "wait", text: "The last start is not confirmed yet" };

  const refused = /^(?:automatic start refused|the builder refused the card): /;
  const kind: ReasonKind = reason === "auto_refused" || reason === "auto_retry_wait" || refused.test(detail) ? "bad"
    : reason === "blocked" || reason === "behind_head" || detail === "the card is blocked by an unfinished predecessor" ? "link"
    : reason === "auto_launching" || reason === "start_unresolved" || reason === "delivery_held" || reason === "auto_gate_wait" && detail.startsWith("checking ") ? "run"
    : "wait";

  const text = detail
    .replace(refused, "Start refused: ")
    .replace(/^the last automatic send of this stay failed(.*); it is tried again/, "The last start failed$1. It is tried again")
    .replace(/^retrying automatic start at /, "The start failed and is tried again at ")
    .replace(/^waiting behind /, "Waits behind ")
    .replace(/^waiting for project manager: /, "Waits for the project manager: ")
    .replace(/^the card was already started in this stay$/, "The card was already started")
    .replace(/^a start for (\S+) to \S+ was sent; its exact input is not yet confirmed finished: (.*) rechecks it$/, "A start was sent to the lead and is not confirmed finished yet. To recheck: $2")
    .replace(/^ready$/, "Ready to start")
    .replace(/^ready — (.)/, (_, first: string) => `Ready. ${first.toUpperCase()}`)
    .replace(/machine capacity full on (.+?) \((\d+) of (\d+) active threads\)/i, `waits for a free session: $2 of $3 taken on $1`)
    .replace(/machine capacity: (.+?) has room \((\d+) of (\d+) active threads\)/i, "free sessions on $1: $2 of $3 taken")
    .replace(/machine capacity unknown: /i, "free sessions on the machine are unknown: ")
    .replace(/(\d+) of (\d+) active threads/, "$1 of $2 sessions taken");
  return { kind, text: `${reason === "capacity_full" ? prefix : ""}${capital(text)}` };
}

const PATHS: Record<ReasonKind, ReactNode> = {
  run: <path d="M8 2a6 6 0 1 1-6 6" />,
  wait: <><circle cx="8" cy="8" r="6" /><path d="M8 5v3l2 1.500" /></>,
  link: <><rect x="3.500" y="7" width="9" height="6.500" rx="1.500" /><path d="M5.500 7V5a2.500 2.500 0 0 1 5 0v2" /></>,
  ask: <><circle cx="8" cy="8" r="6" /><path d="M6.300 6.300a1.750 1.750 0 1 1 2.500 1.700c-.5.25-.8.6-.8 1.100M8 11.200v.01" /></>,
  bad: <path d="M8 2.500 14 13H2zM8 6.500v3M8 11.300v.01" />,
};

export function ReasonIcon({ kind }: { kind: ReasonKind }) {
  return <svg aria-hidden="true" data-reason-icon={kind} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className={`mt-px size-3.5 shrink-0${kind === "run" ? " animate-spin motion-reduce:animate-none" : ""}`}>{PATHS[kind]}</svg>;
}
