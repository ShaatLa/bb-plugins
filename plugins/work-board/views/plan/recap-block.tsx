import { useMemo, useState } from "react";
import type { PlanRecap } from "../../shared/contract.js";
import type { PlanState } from "../../shared/plan.js";
import { errorMessage } from "../../shared/errors.js";
import { useTasksQuery, useTasksRpc } from "../../shell/data.js";
import { formatRelativeTime } from "../activity/time.js";
import { PERSON_AUTHOR } from "./data.js";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { WorkBoardMarkdown } from "../../components/markdown-links";
import { RecapDiff } from "./recap-diff";
import { diffRecap, recapChanged } from "../../shared/recap-diff.js";
import { useRecapAnnotations, useRecapNotes } from "./recap-notes.js";

type SendDelivery = "pending" | "sent" | "failed" | "no_thread";
/** What the owner is told when Changes needed was saved but the queue delivery did not (yet) reach a session; null when it did. Nothing is retried or reopened. */
export function undeliveredMessage(delivery: SendDelivery): string | null {
  const read = "The notes stay on the card as sent; a session reads them with `bb work-board plan recap-notes`.";
  if (delivery === "no_thread") return `Changes saved, but no lead, planner or manager session is available to tell. ${read}`;
  if (delivery === "failed") return `Changes saved, but telling the session failed or was not confirmed. ${read}`;
  if (delivery === "pending") return "Changes saved. Delivery to the session is unconfirmed.";
  return null;
}

/** The states of the owner's decision on the current Overview revision. */
export function recapStateLabel(recap: PlanRecap): string {
  const current = recap.changesRequested?.revision === recap.revision;
  if (current) return `Changes needed${recap.changesRequested?.at ? ` · ${formatRelativeTime(recap.changesRequested.at, Date.now())}` : ""}`;
  if (recap.refreshRequired) return "Being refreshed after a scope change";
  if (recap.approved) return `${recap.approvalRequired ? "Approved" : "Read"} by ${recap.acknowledgedBy} · ${recap.acknowledgedAt ? formatRelativeTime(recap.acknowledgedAt, Date.now()) : ""}`;
  return recap.approvalRequired
    ? (recap.acknowledgedAt ? "Updated after approval" : "Not approved yet")
    : (recap.acknowledgedAt ? "Updated after review" : "Not read yet");
}

/**
 * The Recap of the plan in a highlighted block, with the owner's Approve and Changes needed buttons. The Plan card and the Plan tab render the same block
 * from the same head, so they always agree. Shown only for a plan that has a Recap, in a project with strict planning. The text comes with
 * the head, so the buttons are never offered before the owner can read what he decides on. Changes needed asks for a comment first: it goes to the card and to the lead.
 */
export function RecapBlock({ taskId, recap, planState, onStale, readOnly = false }: { taskId: string; recap: PlanRecap | null | undefined; planState: PlanState; /** Reloads the plan head: the Overview changed after it was loaded. */ onStale: () => void; readOnly?: boolean }) {
  const rpc = useTasksRpc();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [foldChoice, setFoldChoice] = useState<{ key: string; open: boolean } | null>(null);
  const objection = recap?.changesRequested?.revision === recap?.revision ? recap?.changesRequested : null;
  const noteQuery = useRecapNotes(taskId, recap?.body ? recap.revision : undefined);
  const comments = useTasksQuery(
    (rpc) => rpc.call("listComments", { taskId, resolveMetadata: false }),
    ["comments:changed"], [taskId], { enabled: Boolean(objection?.at), relevantTaskIds: [taskId] },
  );
  const requestedAt = Date.parse(objection?.at ?? "");
  // Only an answer after this request reopens it. A manual fold stays put until another answer or revision arrives.
  const responseTimes = [
    ...(noteQuery.data?.notes ?? []).flatMap((note) =>
      note.sentInRevision !== null && note.reply && note.replyBy && note.repliedAt ? [Date.parse(note.repliedAt)] : []),
    ...(comments.data?.comments ?? []).flatMap((comment) =>
      comment.kind === "agent" && comment.threadId ? [Date.parse(comment.createdAt)] : []),
  ];
  const answerAt = responseTimes.reduce((latest, time) => time > requestedAt && time > latest ? time : latest, 0);
  const foldKey = JSON.stringify([taskId, recap?.revision, recap?.approved, objection?.at, answerAt]);
  const foldable = Boolean(recap?.approved || objection);
  const open = !foldable || (foldChoice?.key === foldKey ? foldChoice.open : answerAt > 0);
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
  const annotations = useRecapAnnotations({ taskId, recap, noteQuery, readOnly, active: open, onStale, parts: changed && !full ? parts : null });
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
  // The server checks all drafts at the current revision. Do not treat a pending read as an empty list.
  const canDecide = open && !busy && !readOnly && noteQuery.data?.revision === recap.revision;
  const canApprove = canDecide && !recap.approved && approvalHold === null;
  const approve = () => decide(() => rpc.call("acknowledgePlanRecap", { taskId, revision: recap.revision, baselineRevision: recap.baselineRevision, author: PERSON_AUTHOR }), () => { setAsking(false); setFoldChoice(null); });
  // The drafts go with the request exactly as the owner sees them: the token of that set and their ids in the order shown. Comment-only stays a plain request.
  const sendChanges = () =>
    decide(
      () => rpc.call("requestPlanRecapChanges", { taskId, revision: recap.revision, baselineRevision: recap.baselineRevision, comment, ...(drafts.count > 0 ? { notes: { token: drafts.token, ids: drafts.orderedIds } } : {}), author: PERSON_AUTHOR }),
      // The save and the delivery are two things: the notes and the objection are kept either way, and the message says whether the session was told.
      (sent) => {
        setAsking(false);
        setComment("");
        setFoldChoice(null);
        onStale();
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
      <span data-testid="recap-diff-label">{full ? `Full text of r${recap.revision}` : `Compared with r${recap.baselineRevision}`}</span>
      <Button type="button" size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={() => setFull((value) => !value)}>{full ? "Show comparison" : "Show full text"}</Button>
    </div>
  ) : null;
  const draftLabel = `${drafts.count} note${drafts.count === 1 ? "" : "s"}`;
  const askForChanges = () => { setAsking(true); setMessage(null); };
  const notes = (
    <>
      {objection ? <p data-testid="recap-changes" className="whitespace-pre-wrap text-xs [overflow-wrap:anywhere]"><span className="font-medium">Your comment: </span>{objection.comment}</p> : null}
      {asking ? (
        <div className="space-y-1.5">
          <Textarea autoFocus aria-label="What has to change in the Overview" rows={3} value={comment} disabled={busy} placeholder={drafts.count > 0 ? "A comment (optional with notes)" : "What has to change in the Overview"} className="min-h-16 text-xs" onChange={(event) => setComment(event.target.value)} />
          {drafts.count > 0 ? <p data-testid="recap-drafts-send" className="text-xs text-muted-foreground">{`${drafts.count} draft note${drafts.count === 1 ? "" : "s"} will be sent with it`}</p> : null}
          <div className="flex gap-2">
            <Button type="button" size="sm" className="h-7 px-2.5 text-xs" disabled={busy || readOnly || (!comment.trim() && drafts.count === 0)} onClick={() => void sendChanges()}>Send</Button>
            <Button type="button" size="sm" variant="ghost" className="h-7 px-2.5 text-xs" disabled={busy} onClick={() => { setAsking(false); setComment(""); }}>Cancel</Button>
          </div>
        </div>
      ) : null}
    </>
  );
  const title = <><span className="text-sm font-medium">Overview</span><span role="status" data-testid="recap-state" className="min-w-0 text-xs text-muted-foreground">{recapStateLabel(recap)}</span></>;
  return (
    <section aria-label="Overview" data-testid="recap-block" className={cn("rounded-md border text-sm", recap.approved ? "border-border bg-muted/30" : "border-warning/50 bg-warning/10")}>
      {foldable ? (
        <button type="button" aria-expanded={open} className="flex w-full items-center gap-2 px-3 py-2 text-left" onClick={() => setFoldChoice({ key: foldKey, open: !open })}>
          <Icon name="ChevronRight" aria-hidden className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none", open && "rotate-90")} />
          {title}
          {recap.approved ? <span data-testid="recap-badge" className="ml-auto inline-flex shrink-0 items-center rounded-full border border-success/40 px-2 py-0.5 text-xs font-medium text-success">{recap.approvalRequired ? "Approved" : "Read"}</span> : null}
        </button>
      ) : <h3 aria-label="Overview" className="flex flex-wrap items-center gap-2 px-3 py-2">{title}</h3>}
      <div data-testid="recap-body" aria-hidden={!open} inert={!open} className={cn(foldable && "grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none")} style={foldable ? { gridTemplateRows: open ? "1fr" : "0fr" } : undefined}>
        <div className={cn(foldable && "min-h-0 overflow-hidden")}>
          <div className="space-y-2 px-3 pb-3">
            {toggle}{unchangedNote}{body}{annotations.notesPanel}
            {open && approvalHold ? <p data-reason={approvalHold.reason} className="text-xs text-muted-foreground">{approvalHold.message}</p> : null}
            <div className="flex flex-wrap justify-end gap-2 empty:hidden">
              {canDecide && !asking ? <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={askForChanges}>Changes needed{drafts.count ? ` · ${draftLabel}` : ""}</Button> : null}
              {canApprove ? <Button type="button" size="sm" className="h-7 px-2.5 text-xs" onClick={() => void approve()}>Approve</Button> : null}
            </div>
            {notes}
          </div>
        </div>
      </div>
      <div className="space-y-2 px-3 pb-2 empty:hidden">
        {message ? <p role={message.tone === "error" ? "alert" : "status"} className={message.tone === "error" ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{message.text}</p> : null}
        {stale}
      </div>
      {annotations.styles}
      {annotations.floating}
    </section>
  );
}
