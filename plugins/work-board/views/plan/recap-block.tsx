import { useId, useMemo, useState } from "react";
import type { PlanRecap } from "../../shared/contract.js";
import type { PlanState } from "../../shared/plan.js";
import { errorMessage } from "../../shared/errors.js";
import { useTasksRpc } from "../../shell/data.js";
import { formatRelativeTime } from "../activity/time.js";
import { PERSON_AUTHOR } from "./data.js";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { WorkBoardMarkdown } from "../../components/markdown-links";
import { RecapDiff } from "./recap-diff";
import { diffRecap, recapChanged } from "../../shared/recap-diff.js";
import { useRecapAnnotations } from "./recap-notes.js";

type SendDelivery = "pending" | "sent" | "failed" | "no_thread";
/** What the owner is told when Changes needed was saved but the queue delivery did not (yet) reach a session; null when it did. Nothing is retried or reopened. */
export function undeliveredMessage(delivery: SendDelivery): string | null {
  const read = "The notes stay on the card as sent; a session reads them with `bb work-board plan recap-notes`.";
  if (delivery === "no_thread") return `Changes saved, but no lead, planner or manager session is available to tell. ${read}`;
  if (delivery === "failed") return `Changes saved, but telling the session failed or was not confirmed. ${read}`;
  if (delivery === "pending") return "Changes saved. Delivery to the session is unconfirmed.";
  return null;
}

/** The states of the owner's decision on the current Recap revision; `Changed since you approved it` covers a Recap that was set again after he approved an earlier one. */
export function recapStateLabel(recap: PlanRecap): string {
  const current = recap.changesRequested?.revision === recap.revision;
  if (current) return `Changes needed${recap.changesRequested?.at ? ` · ${formatRelativeTime(recap.changesRequested.at, Date.now())}` : ""}`;
  if (recap.refreshRequired) return "Being refreshed after a scope change";
  if (recap.approved) return `${recap.approvalRequired ? "Approved" : "Read"} by ${recap.acknowledgedBy} · ${recap.acknowledgedAt ? formatRelativeTime(recap.acknowledgedAt, Date.now()) : ""}`;
  return recap.approvalRequired
    ? (recap.acknowledgedAt ? "Changed since you approved it" : "Not approved yet")
    : (recap.acknowledgedAt ? "Changed since you read it" : "Not read yet");
}

/**
 * The Recap of the plan in a highlighted block, with the owner's Approve and Changes needed buttons. The Plan card and the Plan tab render the same block
 * from the same head, so they always agree. Shown only for a plan that has a Recap, in a project with strict planning. The text comes with
 * the head, so the buttons are never offered before the owner can read what he decides on. Changes needed asks for a comment first: it goes to the card and to the lead.
 */
export function RecapBlock({ taskId, recap, planState, onStale, readOnly = false }: { taskId: string; recap: PlanRecap | null | undefined; planState: PlanState; /** Reloads the plan head: the Overview changed after it was loaded. */ onStale: () => void; readOnly?: boolean }) {
  const rpc = useTasksRpc();
  const approvalHintId = useId();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  // An approved Recap folds to one line; a click opens it to read again. View state only, nothing is stored.
  const [open, setOpen] = useState(false);
  // The comment box of Changes needed: closed until the button is pressed, and the text is kept while it is open.
  const [asking, setAsking] = useState(false);
  const [comment, setComment] = useState("");
  // The revision pair the owner tried to decide on when it turned out to be stale; the note shows once the reloaded head carries a different pair.
  const [staleFrom, setStaleFrom] = useState<{ revision: number; baselineRevision: number | null } | null>(null);
  // Show the full current text instead of the diff. View state only: the revision pair the owner acts on is the one the head carries.
  const [full, setFull] = useState(false);
  // A Recap that changed since the owner read it shows what changed against that revision; one with no held baseline shows its plain text.
  const compared = Boolean(recap?.body) && !recap?.acknowledged && recap?.baselineBody != null;
  const parts = useMemo(() => (compared ? diffRecap(recap!.baselineBody!, recap!.body!) : null), [compared, recap?.baselineBody, recap?.body]);
  const changed = parts !== null && recapChanged(parts);
  // Notes on the text: the owner selects a passage in the open Recap (an approved one is read folded, so only once opened). In the diff the
  // selectable text is the current text only; the unchanged stretch holding a note's passage is opened to show it.
  const annotations = useRecapAnnotations({ taskId, recap, readOnly, active: !recap?.approved || open, onStale, parts: changed && !full ? parts : null });
  const drafts = annotations.drafts;
  if (!recap || !recap.body) return null;
  const decide = async (call: () => Promise<{ ok: true; sent?: { delivery: SendDelivery } | null } | { ok: false; error: { code: string; message: string } }>, done?: (sent: { delivery: SendDelivery } | null) => void) => {
    setBusy(true);
    setMessage(null);
    setStaleFrom(null);
    try {
      const result = await call();
      if (!result.ok && result.error.code === "stale_recap") {
        setStaleFrom({ revision: recap.revision, baselineRevision: recap.baselineRevision });
        onStale();
      } else if (!result.ok) setMessage({ tone: "error", text: result.error.message });
      else done?.(result.sent ?? null);
    } catch (error) {
      setMessage({ tone: "error", text: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  };
  const draftHold = drafts.count > 0 ? { reason: "recap_drafts", message: `${drafts.count} draft note${drafts.count === 1 ? "" : "s"} not sent yet: send ${drafts.count === 1 ? "it" : "them"} with Changes needed or delete ${drafts.count === 1 ? "it" : "them"} before approving.` } : null;
  const approvalHold = draftHold ?? (!recap.approvalRequired ? null : planState !== "approved"
    ? { reason: "plan_not_approved", message: "Approve is available after the critic approves the current plan." }
    : recap.refreshRequired ? { reason: "recap_refresh_required", message: "Approve is available after the lead refreshes the Overview for the scope change." } : null);
  const approve = () => decide(() => rpc.call("acknowledgePlanRecap", { taskId, revision: recap.revision, baselineRevision: recap.baselineRevision, author: PERSON_AUTHOR }), () => setAsking(false));
  // The drafts go with the request exactly as the owner sees them: the token of that set and their ids in the order shown. Comment-only stays a plain request.
  const sendChanges = () =>
    decide(
      () => rpc.call("requestPlanRecapChanges", { taskId, revision: recap.revision, baselineRevision: recap.baselineRevision, comment, ...(drafts.count > 0 ? { notes: { token: drafts.token, ids: drafts.orderedIds } } : {}), author: PERSON_AUTHOR }),
      // The save and the delivery are two things: the notes and the objection are kept either way, and the message says whether the session was told.
      (sent) => {
        setAsking(false);
        setComment("");
        const undelivered = sent ? undeliveredMessage(sent.delivery) : null;
        if (undelivered) setMessage({ tone: "ok", text: undelivered });
      },
    );
  const stale = staleFrom && (recap.revision !== staleFrom.revision || recap.baselineRevision !== staleFrom.baselineRevision) ? (
    <p role="status" className="text-xs text-muted-foreground">
      {recap.revision !== staleFrom.revision
        ? `The Overview changed; showing revision r${recap.revision}`
        : `The revision you read changed (${staleFrom.baselineRevision === null ? "none" : `r${staleFrom.baselineRevision}`} before, ${recap.baselineRevision === null ? "none" : `r${recap.baselineRevision}`} now); showing revision r${recap.revision}`}
    </p>
  ) : null;
  const text = <WorkBoardMarkdown content={recap.body} className="text-sm [overflow-wrap:anywhere] [&_:is(h1,h2,h3,h4,h5,h6)]:text-sm" />;
  // The diff is keyed by the displayed pair, so a fold opened in an older diff never opens another block of a newer one.
  const shown = !changed || full ? text : <RecapDiff key={`${recap.baselineRevision}:${recap.revision}`} parts={parts!} openParts={annotations.openParts} />;
  const body = <div ref={annotations.bodyRef}>{shown}</div>;
  // A text that differs from the read one without a visible block difference says so, instead of looking like an unchanged Recap.
  const unchangedNote = compared && !changed ? (
    <p data-testid="recap-diff-label" className="text-xs text-muted-foreground">
      {recap.baselineBody === recap.body ? `Same text as r${recap.baselineRevision}, which you read` : `Only spacing or line breaks changed since r${recap.baselineRevision}`}
    </p>
  ) : null;
  const toggle = changed ? (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <span data-testid="recap-diff-label">{full ? `Full text of r${recap.revision}` : `Changes since r${recap.baselineRevision}`}</span>
      <button type="button" aria-pressed={full} className="underline" onClick={() => setFull((value) => !value)}>{full ? "Show changes" : "Show full text"}</button>
    </div>
  ) : null;
  const objection = recap.changesRequested?.revision === recap.revision ? recap.changesRequested : null;
  const notes = (
    <>
      {objection ? <p data-testid="recap-changes" className="whitespace-pre-wrap text-xs [overflow-wrap:anywhere]"><span className="font-medium">Your comment: </span>{objection.comment}</p> : null}
      {asking ? (
        <div className="space-y-1.5">
          <Textarea aria-label="What has to change in the Overview" rows={3} value={comment} disabled={busy} placeholder={drafts.count > 0 ? "A comment (optional with notes)" : "What has to change in the Overview"} className="min-h-16 text-xs" onChange={(event) => setComment(event.target.value)} />
          {drafts.count > 0 ? <p data-testid="recap-drafts-send" className="text-xs text-muted-foreground">{`${drafts.count} draft note${drafts.count === 1 ? "" : "s"} will be sent with it`}</p> : null}
          <div className="flex gap-2">
            <Button type="button" size="sm" className="h-7 px-2.5 text-xs" disabled={busy || readOnly || (!comment.trim() && drafts.count === 0)} onClick={() => void sendChanges()}>Send</Button>
            <Button type="button" size="sm" variant="ghost" className="h-7 px-2.5 text-xs" disabled={busy} onClick={() => { setAsking(false); setComment(""); }}>Cancel</Button>
          </div>
        </div>
      ) : null}
      {message ? <p role={message.tone === "error" ? "alert" : "status"} className={message.tone === "error" ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{message.text}</p> : null}
      {stale}
    </>
  );
  const changesButton = asking ? null : (
    <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs" disabled={busy || readOnly} onClick={() => { setAsking(true); setMessage(null); }}>Changes needed</Button>
  );
  if (recap.approved)
    return (
      <section aria-label="Overview" data-testid="recap-block" className="rounded-md border border-border bg-muted/30 text-sm">
        <button type="button" aria-expanded={open} className="flex w-full items-center gap-2 px-3 py-2 text-left" onClick={() => setOpen((value) => !value)}>
          <Icon name="ChevronRight" aria-hidden className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none", open && "rotate-90")} />
          <h3 className="text-sm font-medium">Overview</h3>
          <span role="status" data-testid="recap-state" className="min-w-0 truncate text-xs text-muted-foreground">{recapStateLabel(recap)}</span>
          <span data-testid="recap-badge" className="ml-auto inline-flex shrink-0 items-center rounded-full border border-success/40 px-2 py-0.5 text-xs font-medium text-success">{recap.approvalRequired ? "Approved" : "Read"}</span>
        </button>
        {/* Rows from 0fr to 1fr animate the height; reduced motion switches at once. */}
        <div data-testid="recap-body" aria-hidden={!open} inert={!open} className="grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none" style={{ gridTemplateRows: open ? "1fr" : "0fr" }}>
          <div className="min-h-0 overflow-hidden">
            <div className="space-y-2 px-3 pb-3">{body}{annotations.notesPanel}{changesButton}</div>
          </div>
        </div>
        <div className="space-y-2 px-3 pb-2 empty:hidden">{notes}</div>
        {annotations.styles}
        {annotations.floating}
      </section>
    );
  return (
    <section aria-label="Overview" data-testid="recap-block" className="space-y-2 rounded-md border border-warning/50 bg-warning/10 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium">Overview</h3>
        <span role="status" data-testid="recap-state" className="text-xs text-muted-foreground">{recapStateLabel(recap)}</span>
        <span className="ml-auto flex gap-2">
          {changesButton}
          <Button type="button" size="sm" className="h-7 px-2.5 text-xs" disabled={busy || readOnly || approvalHold !== null} aria-describedby={approvalHold ? approvalHintId : undefined} onClick={() => void approve()}>Approve</Button>
        </span>
      </div>
      {approvalHold ? <p id={approvalHintId} data-reason={approvalHold.reason} className="text-xs text-muted-foreground">{approvalHold.message}</p> : null}
      {toggle}
      {unchangedNote}
      {body}
      {annotations.notesPanel}
      {notes}
      {annotations.styles}
      {annotations.floating}
    </section>
  );
}
