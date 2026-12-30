import { isQuestionOpen } from "../../shared/questions";
import { checkFlow, verdictLabels, type CheckChain } from "../../shared/check-flow";
import { DisclosureSummary } from "../../components/disclosure";
import { ActorLabel } from "../../components/thread-chip";
import { delegatedAnswerThread } from "../../shared/thread-ref";
import { isOracleName, ORACLE_NAMES } from "../../shared/oracle";
import { createContext, useContext, useEffect, useId, useMemo, useState, useRef, type ReactNode } from "react";
import { experimental_ImageLightbox as ImageLightbox } from "@get-bb/plugin-sdk/app";
import { cn } from "@/lib/utils";
import { Icon } from "@/components/ui/icon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useTasksQuery, useTasksRpc } from "../../shell/data";
import type { PlanIterationDecision, QuestionLinkedTask, TaskQuestion } from "../../shared/contract";
import { taskHref } from "../../shared/task-link";
import { errorMessage } from "../../shared/errors";
import { LinkedText } from "../../components/linked-text";
import { BbLink } from "../../components/bb-link";
import { useMarkdownLinkClick } from "../../components/markdown-links";
import { clearAnswerDraft, readAnswerDraft, readAnswerFiles, sweepAnswerDrafts, writeAnswerDraft, writeAnswerFiles } from "./answer-draft";

import { uploadAttachment, Lightbox } from "./attachments";
import { AttachmentTracks } from "../activity/task-activity";
import { checkChanges } from "./check-changes";
import { formatRelativeTime, formatFileSize, useNowTick } from "../activity/time";
import { questionAnchor } from "./paused";
import { MAX_ATTACHMENT_SIZE_BYTES } from "../../shared/attachments";
import type { Attachment } from "../../shared/contract";

/** Files chosen for an answer, shown inside the answer box like bb's chat composer. */
function PendingFiles({ files, onRemove }: { files: readonly File[]; onRemove: (index: number) => void }) {
  const urls = useMemo(() => files.map(file => file.type.startsWith("image/") ? URL.createObjectURL(file) : null), [files]);
  useEffect(() => () => urls.forEach(url => url && URL.revokeObjectURL(url)), [urls]);
  const images = files.map((_, index) => index).filter(index => urls[index]);
  const [open, setOpen] = useState<number | null>(null);
  const at = open === null ? -1 : images.indexOf(open);
  return (
    <div className="flex flex-wrap gap-2 px-2 pt-2">
      {files.map((file, index) => (
        <span key={`${index}:${file.name}`} className="group relative inline-flex items-center">
          {urls[index] ? (
            <button type="button" className="block size-14 overflow-hidden rounded-md border border-border" aria-label={`Preview ${file.name}`} onClick={() => setOpen(index)}>
              <img src={urls[index]!} alt={file.name} className="size-full object-cover" />
            </button>
          ) : (
            <span className="inline-flex h-14 max-w-48 items-center gap-1.5 rounded-md border border-border px-2 text-xs">
              <Icon name="File" className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0"><span className="block truncate">{file.name}</span><span className="text-muted-foreground">{formatFileSize(file.size)}</span></span>
            </span>
          )}
          <button type="button" aria-label={`Remove ${file.name}`} title={`Remove ${file.name}`}
            className="absolute -top-1.5 -right-1.5 flex size-4 items-center justify-center rounded-full border border-border bg-background text-[10px] leading-none text-muted-foreground hover:text-foreground"
            onClick={() => onRemove(index)}>×</button>
        </span>
      ))}
      {open !== null && urls[open] ? (
        <ImageLightbox
          isOpen
          imageSrc={urls[open]!}
          imageAlt={files[open]!.name}
          title={files[open]!.name}
          hasMultipleImages={images.length > 1}
          previousDisabled={at <= 0}
          nextDisabled={at >= images.length - 1}
          onPrevious={() => setOpen(images[at - 1] ?? open)}
          onNext={() => setOpen(images[at + 1] ?? open)}
          onClose={() => setOpen(null)}
        />
      ) : null}
    </div>
  );
}

/**
 * Saving an answer snapshots the unanswered state it replaces; that snapshot repeats the
 * current question, so only versions that were answered or worded differently are shown.
 */
function meaningfulHistory(question: TaskQuestion) {
  const states = [...question.history, question];
  return question.history.filter((entry, index) => {
    const next = states[index + 1]!;
    return Boolean(entry.answeredBy) || entry.prompt !== next.prompt || entry.mode !== next.mode ||
      JSON.stringify(entry.steps) !== JSON.stringify(next.steps) ||
      JSON.stringify(entry.options.map(option => option.label)) !== JSON.stringify(next.options.map(option => option.label));
  });
}

function AnswerAttachments({ commentId }: { commentId: string }) {
  const query = useTasksQuery(async rpc => (await rpc.call("listAttachments", { commentId })).attachments, ["tasks:changed", "comments:changed"], [commentId]);
  const [image, setImage] = useState<Attachment | null>(null);
  return <>
    <AttachmentTracks attachments={query.data ?? []} onOpenImage={setImage} />
    {image ? <Lightbox attachment={image} onClose={() => setImage(null)} /> : null}
  </>;
}

// shortcut: Honor explicit legacy suffixes until old questions carry recommendation metadata.
const LEGACY_RECOMMENDATION = /\s*\((?:рекомендую|recommended)\)\s*$/i;

function OptionText({ option }: { option: TaskQuestion["options"][number] }) {
  const legacy =
    option.recommended === undefined &&
    LEGACY_RECOMMENDATION.test(option.label);
  const label = legacy
    ? option.label.replace(LEGACY_RECOMMENDATION, "")
    : option.label;
  return (
    <span className="min-w-0 break-words">
      {option.recommended || legacy ? (
        <strong className="font-semibold">{label}</strong>
      ) : (
        label
      )}
      {option.recommendationReason ? (
        <span className="mt-0.5 block text-xs font-normal text-muted-foreground">
          {option.recommendationReason}
        </span>
      ) : null}
    </span>
  );
}

/** A question as the list returns it: the card on the other end of a supersede link that leaves this card comes with it. */
type ListedQuestion = TaskQuestion & { supersedesTask?: QuestionLinkedTask; supersededByTask?: QuestionLinkedTask };

/** Names the card on the other end of a check that was replaced across cards, with a link to it. */
function CrossCardLink({ link, children }: { link: QuestionLinkedTask; children: React.ReactNode }) {
  return <>{children} <a href={taskHref(link.key)} className="text-primary underline">{link.key}</a>{link.archived ? " (archived)" : ""}</>;
}

/** Read-only revision history; shared by live questions and superseded checks. */
function QuestionHistory({ question }: { question: TaskQuestion }) {
  return meaningfulHistory(question).length ? (
    <details className="text-xs text-muted-foreground">
      <DisclosureSummary>
        History · {meaningfulHistory(question).length}
      </DisclosureSummary>
      <ol className="mt-2 space-y-3">
        {[...meaningfulHistory(question)].reverse().map((entry) => (
          <li
            key={entry.revision}
            className="space-y-1 border-t border-border pt-2"
          >
            <p>
              Revision {entry.revision} · {new Date(entry.updatedAt).toLocaleString()}
            </p>
            <div className="whitespace-pre-wrap break-words">
              <LinkedText text={entry.prompt} />
            </div>
            {entry.steps.length > 0 && <ol className="list-decimal pl-6">{entry.steps.map((step, i) => <li key={i}><LinkedText text={step} /></li>)}</ol>}
            <p>
              {entry.mode === "single"
                ? "Single choice"
                : "Multiple choice"}
            </p>
            <ul>
              {entry.options.map((option) => (
                <li key={option.id} className="break-words">
                  {entry.selectedOptionIds.includes(option.id)
                    ? "✓ "
                    : "• "}
                  <OptionText option={option} />
                </li>
              ))}
            </ul>
            <p className="whitespace-pre-wrap break-words">
              Answer:{" "}
              {[
                ...entry.options
                  .filter((option) =>
                    entry.selectedOptionIds.includes(option.id),
                  )
                  .map((option) => option.label),
                ...(entry.answerText ? [entry.answerText] : []),
              ].join("; ") || "none, replaced before an answer"}
              {entry.answeredBy && <> · {delegatedAnswerThread(entry.answeredBy) ? <AnswerAuthor name={entry.answeredBy} /> : entry.answeredBy}</>}
            </p>
          </li>
        ))}
      </ol>
    </details>
  ) : null;
}

function answerOf(state: TaskQuestion["history"][number]) {
  return [
    ...state.options.filter(option => state.selectedOptionIds.includes(option.id)).map(option => option.label),
    ...(state.answerText ? [state.answerText] : []),
  ].join("; ");
}

const QuestionNow = createContext(0);

function QuestionClock({ children }: { children: ReactNode }) {
  const now = useNowTick();
  return <QuestionNow.Provider value={now}>{children}</QuestionNow.Provider>;
}

function QuestionTime({ date }: { date: string }) {
  const now = useContext(QuestionNow);
  return <time dateTime={date} title={new Date(date).toLocaleString()}>{formatRelativeTime(date, now)}</time>;
}

function Replacement({ previous, question, targetId }: { previous: TaskQuestion; question: TaskQuestion; targetId: string }) {
  const revisions = [...previous.history, previous];
  let latest = revisions.length - 1;
  while (latest >= 0 && !revisions[latest]!.selectedOptionIds.length && !revisions[latest]!.answerText) latest--;
  const answer = revisions[latest];
  let first = latest;
  while (first > 0 && answer) {
    const prior = revisions[first - 1]!;
    if (prior.answerText !== answer.answerText || prior.selectedOptionIds.length !== answer.selectedOptionIds.length ||
        !prior.selectedOptionIds.every(id => answer.selectedOptionIds.includes(id))) break;
    first--;
  }
  const origin = revisions[first];
  const changes = checkChanges(previous, question);
  return <div className="space-y-1 rounded-md bg-muted/50 p-2 text-xs break-words">
    <p className="font-medium"><a href={`#${targetId}`} className="text-primary underline" onClick={event => {
        const target = event.currentTarget.ownerDocument.getElementById(targetId);
        if (!target) return;
        event.preventDefault();
        for (let details = target.closest("details"); details; details = details.parentElement?.closest("details") ?? null) details.open = true;
        target.focus();
        target.scrollIntoView?.({ block: "nearest" });
      }}>Replaces an earlier check</a></p>
    <p className="whitespace-pre-wrap">{answer && origin ? <>
      {answer === previous ? "Answer" : "No current answer · last answer"}
      {origin.answeredBy && <> · <AnswerAuthor name={origin.answeredBy} /></>} · <QuestionTime date={origin.updatedAt} />: {answerOf(answer)}
    </> : "Not answered"}</p>
    {changes.length > 0 && <p>Changed from the replaced check: {changes.map((change, index) =>
      <span key={index}>{index > 0 && <br />}{change}</span>)}</p>}
  </div>;
}

function SupersededQuestion({ question, successor, targetId, replacement }: {
  question: ListedQuestion; successor: TaskQuestion | undefined; targetId: string; replacement: React.ReactNode;
}) {
  const answer = answerOf(question);
  // A withdrawal, a reopen and an edit all leave the earlier answer only in history; the history view shows which.
  const previous = !answer && question.history.some((entry) => entry.answeredBy);
  return (
    <div id={targetId} tabIndex={-1} aria-label={`Superseded check: ${question.prompt}`} className="space-y-1 rounded-md border border-dashed border-border p-3 text-sm opacity-70">
      {replacement}
      <div className="break-words"><LinkedText text={question.prompt} /> <span className="text-xs text-muted-foreground">Check</span></div>
      <div className="text-xs text-muted-foreground">
        {question.supersededByTask ? <CrossCardLink link={question.supersededByTask}>Replaced by a check on</CrossCardLink> : "Replaced by a later check"}{successor && <>: <div className="inline-block max-w-[40ch] truncate align-bottom" title={successor.prompt}><LinkedText text={successor.prompt} copy={false} /></div></>}
        {question.supersededAt ? ` · ${new Date(question.supersededAt).toLocaleString()}` : ""}
      </div>
      <p className="whitespace-pre-wrap break-words text-xs">
        {answer ? <>Answer: {answer}{question.answeredBy ? <> · <AnswerAuthor name={question.answeredBy} /></> : null}</>
          : previous ? "Previously answered; no current answer when superseded"
          : "No answer before it was superseded"}
      </p>
      {question.answerCommentId ? <AnswerAttachments commentId={question.answerCommentId} /> : null}
      <OracleOpinion question={question} />
      <QuestionHistory question={question} />
    </div>
  );
}

/**
 * A check that is no longer waiting for the owner: a failed one in the live list, or a confirmed, answered one in Earlier.
 * It reads the verdict and the comment; "Change answer" opens the usual answer form under it.
 */
const oracleNameOf = (oracle: { audience?: "ui" }) => ORACLE_NAMES[oracle.audience ?? "decision"];

function AnswerAuthor({ name }: { name: string }) {
  const threadId = delegatedAnswerThread(name);
  return threadId ? <><ActorLabel name={name} threadId={threadId} /> for the owner</> : <ActorLabel name={name} />;
}

function OracleOpinion({ question }: { question: TaskQuestion }) {
  const opinion = question.opinion;
  if (!opinion) return null;
  const name = opinion.audience === "ui" ? "UI Oracle" : "Oracle";
  const labels = question.options.filter(option => opinion.selectedOptionIds.includes(option.id)).map(option => option.label);
  return <details className="border-t border-border pt-2 text-sm">
    <DisclosureSummary className="text-xs text-muted-foreground">{name} opinion{opinion.cannotDecide ? " unavailable" : ""}</DisclosureSummary>
    <div className="mt-2 space-y-1 pl-4 whitespace-pre-wrap break-words">
      {labels.length ? <p className="font-semibold">{labels.join("; ")}</p> : null}
      {opinion.answerText ? <p><LinkedText text={opinion.answerText} /></p> : null}
    </div>
  </details>;
}

function CompactCheck({ question, heading, tone, form, changeable }: {
  question: TaskQuestion; heading: string; tone: "problem" | "quiet"; form: ReactNode; changeable: boolean;
}) {
  const [changing, setChanging] = useState(false);
  const labels = question.options.filter((option) => question.selectedOptionIds.includes(option.id)).map((option) => option.label);
  // The verdict labels of this check are already in the heading; any other chosen option is the verdict itself.
  const verdicts = verdictLabels(question.options);
  const chosen = labels.filter((label) => !verdicts.includes(label));
  return (
    <div className="space-y-2">
      <div className="space-y-1 rounded-md border border-border p-3 text-sm">
        <p className={cn("text-xs font-semibold", tone === "problem" ? "text-warning" : "text-muted-foreground")}>{heading}</p>
        <div className="break-words"><LinkedText text={question.prompt} /></div>
        {chosen.length ? <p className="break-words text-xs text-muted-foreground">{chosen.join("; ")}</p> : null}
        {question.answerText ? <div className="whitespace-pre-wrap break-words text-xs"><LinkedText text={question.answerText} /></div> : null}
        {question.answeredBy && (delegatedAnswerThread(question.answeredBy) || isOracleName(question.answeredBy)) ? <p className="text-xs text-muted-foreground">Answered by <AnswerAuthor name={question.answeredBy} /></p> : null}
        {question.answerCommentId ? <AnswerAttachments commentId={question.answerCommentId} /> : null}
        {!changing ? <OracleOpinion question={question} /> : null}
        {changeable ? <Button size="sm" variant="ghost" className="h-6 px-1 text-xs" onClick={() => setChanging(!changing)}>{changing ? "Keep answer" : "Change answer"}</Button> : null}
      </div>
      {changing ? form : null}
    </div>
  );
}

function QuestionAnswer({
  question,
  onSave,
  onEdit,
  onError,
  onAskOracle,
  replacement,
}: {
  question: TaskQuestion;
  /** The replaced check's answer, shown inside this card above the prompt. */
  replacement?: ReactNode;
  onSave: (ids: string[], answerText: string | null, files: File[]) => Promise<void>;
  onEdit: () => void;
  onAskOracle: () => Promise<void>;
  onError: (message: string) => void;
}) {
  const [askingOracle, setAskingOracle] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const filesLoaded = useRef(false);
  useEffect(() => {
    let live = true;
    void readAnswerFiles(question.id, question.revision).then(saved => {
      if (!live) return;
      filesLoaded.current = true;
      if (saved.length) setFiles(current => current.length ? current : saved);
    });
    return () => { live = false; };
  }, [question.id, question.revision]);
  useEffect(() => {
    if (filesLoaded.current) void writeAnswerFiles(question.id, question.revision, files);
  }, [files, question.id, question.revision]);
  const picker = useRef<HTMLInputElement>(null);
  const addFiles = (chosen: File[]) => {
    const valid = chosen.filter(file => {
      if (file.size <= MAX_ATTACHMENT_SIZE_BYTES) return true;
      onError(`File "${file.name}" exceeds the 25 MB attachment limit`);
      return false;
    });
    setFiles(current => [...current, ...valid]);
  };
  const [draft] = useState(() => readAnswerDraft(question.id, question.revision));
  const [selected, setSelected] = useState(draft?.selected ?? question.selectedOptionIds);
  const [other, setOther] = useState(draft?.other ?? question.answerText !== null);
  const [text, setText] = useState(draft?.text ?? question.answerText ?? "");
  useEffect(() => {
    const saved = JSON.stringify([...selected].sort()) === JSON.stringify([...question.selectedOptionIds].sort()) && text === (question.answerText ?? "");
    writeAnswerDraft(question.id, question.revision, saved ? null : { selected, other, text });
  }, [selected, other, text, question.id, question.revision, question.selectedOptionIds, question.answerText]);
  const answerText = other ? text.trim() || null : null;
  const [confirmWithdraw, setConfirmWithdraw] = useState(false);
  const [saving, setSaving] = useState(false);
  const unchanged =
    JSON.stringify([...selected].sort()) ===
      JSON.stringify([...question.selectedOptionIds].sort()) &&
    answerText === question.answerText;
  // Oracle's saved answer can be kept as it is and taken over: the same choice is saved again under the owner's name.
  const takeover = isOracleName(question.answeredBy);
  const openLink = useMarkdownLinkClick();
  return (
    <div className="space-y-2 rounded-md border border-border p-3">
    {replacement}
    <fieldset
      aria-label={question.prompt}
      className="m-0 min-w-0 space-y-2 border-0 p-0"
      disabled={saving}
    >
      <div data-question-prompt="" className="max-w-full text-sm font-medium break-words">
        <LinkedText text={question.prompt} /> <span className="text-xs text-muted-foreground">{question.kind === "check" ? "Check" : "Decision"}</span>
      </div>
      {question.mockupUrl ? (
        <p className="text-sm [overflow-wrap:anywhere]">
          Mockup: <BbLink href={question.mockupUrl} onClickCapture={openLink} onAuxClickCapture={openLink} target="_blank" rel="noopener" className="text-primary underline underline-offset-2">{question.mockupUrl}</BbLink>
        </p>
      ) : null}
      {question.steps.length ? (
        <ol aria-label="How to check" className="list-decimal space-y-1 pl-6 text-sm">
          {question.steps.map((step, index) => <li key={index} className="break-words"><LinkedText text={step} /></li>)}
        </ol>
      ) : null}
      {question.kind === "check" ? null : (
        <p className="text-xs text-muted-foreground">
          {question.mode === "single" ? "Choose one answer" : "Choose one or more answers"}
        </p>
      )}
      {question.options.map((option) => (
        <label
          key={option.id}
          className="flex cursor-pointer items-start gap-2 text-sm"
        >
          <input
            className="mt-0.5 size-4 shrink-0 accent-primary"
            type={question.mode === "single" ? "radio" : "checkbox"}
            name={question.id}
            checked={selected.includes(option.id)}
            onChange={(event) => {
              // A check keeps its comment next to the verdict; a single-choice decision is an option or text, not both.
              if (question.mode === "single" && question.kind !== "check") { setOther(false); setText(""); }
              setSelected(
                question.mode === "single"
                  ? [option.id]
                  : event.target.checked
                    ? [...selected, option.id]
                    : selected.filter((id) => id !== option.id),
              );
            }}
          />
          <OptionText option={option} />
        </label>
      ))}
      <div
        className="rounded-md border border-input focus-within:ring-1 focus-within:ring-ring"
        onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
        onDrop={event => {
          if (event.dataTransfer.files.length) { event.preventDefault(); addFiles(Array.from(event.dataTransfer.files)); }
        }}
      >
        {files.length ? <PendingFiles files={files} onRemove={index => setFiles(current => current.filter((_, at) => at !== index))} /> : null}
        <Textarea
          className="border-0 shadow-none focus-visible:ring-0"
          onPaste={event => {
            const pasted = Array.from(event.clipboardData.files);
            if (pasted.length) { event.preventDefault(); addFiles(pasted); }
          }}
          aria-label={question.kind === "check" ? "Comment (optional)" : "Your answer"}
          placeholder={question.kind === "check" ? "Comment (optional)" : "Your answer (optional)"}
          value={text}
          maxLength={10_000}
          onChange={(event) => {
            setText(event.target.value);
            setOther(Boolean(event.target.value.trim()));
            if (question.mode === "single" && question.kind !== "check") setSelected([]);
          }}
        />
        <div className="flex px-1.5 pb-1.5">
          <input ref={picker} type="file" multiple hidden aria-label="Answer files" onChange={event => {
            addFiles(Array.from(event.target.files ?? [])); event.target.value = "";
          }} />
          <Button type="button" size="icon" variant="ghost" className="size-7" aria-label="Attach files" onClick={() => picker.current?.click()}>
            <Icon name="Paperclip" className="size-4" />
          </Button>
        </div>
      </div>
      {question.answerCommentId ? <AnswerAttachments commentId={question.answerCommentId} /> : null}
      {question.answeredBy ? (
        <p className="text-xs text-muted-foreground">
          Answered by <AnswerAuthor name={question.answeredBy} />
          {question.oracle?.state === "answered" ? " · you can change it, or save it again to take it over" : null}
        </p>
      ) : null}
      {!question.answeredBy && question.oracle && question.oracle.state !== "answered" ? (
        <p className="text-xs text-muted-foreground" role="status">
          {question.oracle.state === "pending" ? "Being sent to" : "Waiting for"} {oracleNameOf(question.oracle)} · <ActorLabel name={oracleNameOf(question.oracle)} threadId={question.oracle.threadId} />. It is off your list; answer here at any time and your answer wins.
        </p>
      ) : null}
      {!question.answeredBy &&
      question.history.some((entry) => entry.answeredBy) ? (
        <p className="text-xs text-warning">
          A new answer is required. Previous decisions are retained in history.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={(unchanged && !files.length && !takeover) || saving || (other && !answerText) || (files.length > 0 && !selected.length && !answerText)}
          onClick={async () => {
            setSaving(true);
            try {
              await onSave(selected, answerText, files);
              clearAnswerDraft(question.id);
              setFiles([]);
            } catch (error) {
              onError(errorMessage(error));
            } finally {
              setSaving(false);
            }
          }}
        >
          {takeover && unchanged ? "Take over answer" : "Save answer"}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={(selected.length === 0 && !other) || saving}
          onClick={() => {
            setSelected([]);
            setOther(false);
            setText("");
          }}
        >
          Clear selection
        </Button>
        {question.answeredBy ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={async () => {
              if (!confirmWithdraw) { setConfirmWithdraw(true); return; }
              setSaving(true);
              try {
                await onSave([], null, []);
                setSelected([]); setOther(false); setText("");
              } catch (error) {
                onError(errorMessage(error));
              } finally {
                setSaving(false);
                setConfirmWithdraw(false);
              }
            }}
          >
            {confirmWithdraw ? "Confirm: withdraw and notify the agent" : "Withdraw answer"}
          </Button>
        ) : null}
      </div>
      <Button size="sm" variant="ghost" onClick={onEdit}>
        Edit question
      </Button>
      {question.oracleOpinionRequest && !question.opinion ? <div className="border-t border-border pt-2 text-xs text-muted-foreground">
        {question.oracleOpinionRequest.state === "pending" || askingOracle ? <p role="status" className="flex items-center gap-1.5"><Icon name="Spinner" className="size-3 animate-spin" />Oracle is thinking…</p> : <>
          <Button size="sm" variant="outline" onClick={async () => { setAskingOracle(true); try { await onAskOracle(); } catch (error) { onError(errorMessage(error)); } finally { setAskingOracle(false); } }}>Ask Oracle</Button>
          {question.oracleOpinionRequest.reason ? <p className="mt-2 text-destructive">{question.oracleOpinionRequest.reason}</p> : null}
        </>}
      </div> : null}
      <OracleOpinion question={question} />
      <QuestionHistory question={question} />
    </fieldset>
    </div>
  );
}

function IterationAnswer({ question, decision, onSave, onError }: {
  question: TaskQuestion;
  decision: PlanIterationDecision["decision"];
  onSave: (option: string) => Promise<void>;
  onError: (message: string) => void;
}) {
  const [selected, setSelected] = useState(question.selectedOptionIds[0]);
  const [saving, setSaving] = useState(false);
  const byOracle = isOracleName(question.answeredBy);
  const takeOver = async (option: string) => {
    setSaving(true);
    try { await onSave(option); } catch (error) { onError(errorMessage(error)); }
    finally { setSaving(false); }
  };
  return (
    <fieldset className="space-y-2 rounded-md border border-border p-3" aria-label={question.prompt} disabled={saving}>
      <p className="text-sm font-medium"><LinkedText text={question.prompt} /></p>
      {!question.answeredBy && question.oracle && question.oracle.state !== "answered" ? (
        <p className="text-xs text-muted-foreground" role="status">
          {question.oracle.state === "pending" ? "Being sent to" : "Waiting for"} {oracleNameOf(question.oracle)} · <ActorLabel name={oracleNameOf(question.oracle)} threadId={question.oracle.threadId} />. It is off your list; answer here at any time and your answer wins.
        </p>
      ) : null}
      {question.answeredBy ? <p className="text-xs text-muted-foreground">Answered by <AnswerAuthor name={question.answeredBy} />{byOracle ? " · it stays as it is until you take it over" : null}</p> : null}
      {!decision ? <>
        <p className="text-sm">{answerOf(question) || "Decision unavailable"}</p>
        {byOracle && question.selectedOptionIds[0] ? <Button size="sm" disabled={saving} onClick={() => void takeOver(question.selectedOptionIds[0]!)}>Take over answer</Button> : null}
      </> : <>
        {question.options.map(option => (
          <label key={option.id} className="flex items-start gap-2 text-sm">
            <input type="radio" name={question.id} checked={selected === option.id} onChange={() => setSelected(option.id)} />
            <OptionText option={option} />
          </label>
        ))}
        {selected === decision.cutOptionId && selected !== question.selectedOptionIds[0] ? (
          <p className="text-xs text-muted-foreground">Current project limit: {decision.additionalVersions} additional {decision.additionalVersions === 1 ? "version" : "versions"}.</p>
        ) : null}
        <Button size="sm" disabled={!selected || (selected === question.selectedOptionIds[0] && !byOracle)} onClick={() => { if (selected) void takeOver(selected); }}>
          {byOracle && selected === question.selectedOptionIds[0] ? "Take over answer" : "Save answer"}
        </Button>
      </>}
      <OracleOpinion question={question} />
      <QuestionHistory question={question} />
    </fieldset>
  );
}

export function QuestionsSection({
  taskId,
  oracleThreadId,
  uiOracleThreadId,
  iteration,
  iterationError,
  onIterationChanged,
  query,
  adding,
  onAddingChange,
  onError,
}: {
  taskId: string;
  /** The card's own Oracle sessions: their chats open from here in both modes. */
  oracleThreadId?: string;
  uiOracleThreadId?: string;
  iteration?: PlanIterationDecision;
  iterationError?: string | null;
  onIterationChanged?: () => void;
  query: Pick<ReturnType<typeof useTasksQuery<ListedQuestion[]>>, "data" | "error" | "refresh">;
  adding: boolean;
  onAddingChange: (adding: boolean) => void;
  onError: (message: string) => void;
}) {
  const rpc = useTasksRpc();
  useEffect(() => { void sweepAnswerDrafts(); }, []);
  const [prompt, setPrompt] = useState("");
  const [options, setOptions] = useState<
    (Omit<TaskQuestion["options"][number], "id"> & { id?: string })[]
  >([{ label: "" }, { label: "" }]);
  const [multiple, setMultiple] = useState(false);
  const [kind, setKind] = useState<"decision" | "check">("decision");
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<TaskQuestion | null>(null);
  const [reopen, setReopen] = useState(false);
  useEffect(() => {
    if (!adding) return;
    setEditing(null);
    setPrompt("");
    setOptions([{ label: "" }, { label: "" }]);
    setMultiple(false);
    setKind("decision");
    setReopen(false);
  }, [adding]);
  const closeForm = () => {
    setEditing(null);
    onAddingChange(false);
  };
  // The edit form holds the revision it opened; once the question moved on or was superseded, saving it can only fail.
  useEffect(() => {
    if (!editing || !query.data) return;
    const fresh = query.data.find((question) => question.id === editing.id);
    if (fresh && !fresh.supersededBy && !fresh.withdrawnAt && fresh.revision === editing.revision) return;
    setEditing(null);
    onError(fresh?.withdrawnAt ? "This question was withdrawn, so the edit was closed." : fresh?.supersededBy ? "This check was replaced by a newer one, so the edit was closed." : "This question changed, so the edit was closed. Open it again to edit the current version.");
  }, [query.data, editing, onError]);
  const all = query.data ?? [];
  const byId = new Map(all.map((question) => [question.id, question]));
  // A superseded check sits under its successor; one whose successor is missing stays in the timeline, still read-only.
  const nested = (question: TaskQuestion) => Boolean(question.supersededBy && byId.has(question.supersededBy));
  const predecessors = (question: TaskQuestion) => {
    const chain: TaskQuestion[] = [];
    for (let at = question.supersedes ? byId.get(question.supersedes) : undefined; at && chain.length < all.length; at = at.supersedes ? byId.get(at.supersedes) : undefined) chain.push(at);
    return chain;
  };
  const sectionId = useId();
  const targetId = (id: string) => `${sectionId}-check-${id}`;
  const replacement = (question: ListedQuestion) => {
    // The replaced check of another card is not in this list; the note names that card instead.
    if (question.supersedesTask) return <p className="text-xs text-muted-foreground"><CrossCardLink link={question.supersedesTask}>Replaces a rejected check on</CrossCardLink></p>;
    const previous = question.supersedes && byId.get(question.supersedes);
    return previous && previous.kind === "check" && previous.taskId === question.taskId
      ? <Replacement previous={previous} question={question} targetId={targetId(previous.id)} /> : null;
  };
  const renderSuperseded = (question: ListedQuestion) => (
    <SupersededQuestion key={question.id} question={question} successor={byId.get(question.supersededBy!)}
      targetId={targetId(question.id)} replacement={replacement(question)} />
  );
  /** `compact` shows a check as a read-only card; `form` is the usual answer form it opens on "Change answer". */
  const renderQuestion = (question: ListedQuestion, compact?: (form: ReactNode) => ReactNode) => {
    if (!iteration && !iterationError && question.kind === "decision") return <div key={question.id} className="text-sm text-muted-foreground"><LinkedText text={question.prompt} /></div>;
    if (iteration?.questionIds.includes(question.id) && !question.withdrawnAt && !question.supersededBy) {
      const current = iteration.decision;
      return <div key={question.id} id={questionAnchor(question.id)}>
        <IterationAnswer key={question.revision} question={question}
          decision={current?.questionId === question.id && current.choice !== "grant" ? current : null}
          onError={onError} onSave={async option => {
            await rpc.call("answerQuestion", {
              questionId: question.id, revision: question.revision, selectedOptionIds: [option], authorName: "You",
            });
            query.refresh();
            onIterationChanged?.();
          }} />
      </div>;
    }
    const chain = predecessors(question);
    const decision = question.withdrawnByDecision;
    const body = question.supersededBy ? renderSuperseded(question) : <>
        {question.withdrawnAt ? <div className="space-y-1 rounded-md border border-border p-3">
          {replacement(question)}
          <div className="font-medium break-words"><LinkedText text={question.prompt} /></div>
          <p className="text-xs text-muted-foreground">Withdrawn by <ActorLabel name={question.withdrawnBy!} /> · <QuestionTime date={question.withdrawnAt} />: {question.withdrawReason}</p>
          {decision ? <>
            <p className="text-xs text-muted-foreground">Owner decision {byId.has(decision.id) ? (
              <a href={`#${questionAnchor(decision.id)}`} className="text-primary underline" onClick={event => {
                const target = event.currentTarget.ownerDocument.getElementById(questionAnchor(decision.id));
                if (!target) return;
                event.preventDefault();
                for (let details = target.closest("details"); details; details = details.parentElement?.closest("details") ?? null) details.open = true;
                target.scrollIntoView?.({ block: "nearest" });
              }}>{decision.id}</a>
            ) : decision.id} (revision {decision.revision})</p>
            <p className="whitespace-pre-wrap text-xs">Answer: <LinkedText text={answerOf(question)} /></p>
            {question.answerCommentId ? <AnswerAttachments commentId={question.answerCommentId} /> : null}
          </> : null}
        </div> : <QuestionAnswer
          key={`${question.id}:${question.revision}`}
          question={question}
          replacement={replacement(question)}
          onError={onError}
          onAskOracle={async () => { await rpc.call("requestOracleOpinion", { questionId: question.id, revision: question.revision }); query.refresh(); }}
          onEdit={() => {
            onAddingChange(false);
            setEditing(question);
            setPrompt(question.prompt);
            setOptions(question.options);
            setMultiple(question.mode === "multiple");
            setKind(question.kind);
            setReopen(false);
          }}
          onSave={async (selectedOptionIds, answerText, files) => {
            const attachmentIds: string[] = [];
            let result;
            try {
              for (const file of files) attachmentIds.push((await uploadAttachment(file, { taskId })).attachmentId);
              result = await rpc.call("answerQuestion", {
              attachmentIds,
              questionId: question.id,
              revision: question.revision,
              selectedOptionIds,
              answerText,
              authorName: "You",
            });
            } catch (error) {
              await Promise.allSettled(attachmentIds.map(attachmentId => rpc.call("deleteAttachment", { attachmentId })));
              throw error;
            }
            query.refresh();
            if (result.notification === "failed")
              onError(
                "Answer saved, but the agent could not be notified. Notify its thread manually.",
              );
          }}
        />}
      </>;
    return <div key={question.id} id={questionAnchor(question.id)} className="space-y-2">
      {compact && !question.supersededBy && !question.withdrawnAt ? compact(body) : body}
      {chain.length ? (
        <details className="pl-3">
          <DisclosureSummary className="text-xs text-muted-foreground">
            Superseded checks · {chain.length}
          </DisclosureSummary>
          <div className="mt-2 space-y-2">
            {chain.map(renderSuperseded)}
          </div>
        </details>
      ) : null}
    </div>;
  };
  const flow = checkFlow(all);
  const decisions = all.filter((question) => question.kind !== "check").sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const openDecisions = decisions.filter(isQuestionOpen);
  const heads = (chain: CheckChain) => byId.get(chain.headId)!;
  // The live list holds the checks that wait for the owner or for a fix: open, held and failed ones, in the visible rounds.
  // Numbers are never recounted, so the list shows gaps where checks moved to Earlier.
  const isLive = (chain: CheckChain) => chain.state === "open" || chain.state === "held" || chain.state === "problem";
  const shownRounds = flow.rounds.filter((round) => round.visible).map((round) => ({ ...round, chains: round.chains.filter(isLive) }))
    .filter((round) => round.chains.length);
  const shown = new Set(shownRounds.flatMap((round) => round.chains.map((chain) => chain.headId)));
  const earlierChains = flow.chains.filter((chain) => !shown.has(chain.headId));
  const earlierDecisions = decisions.filter((question) => !isQuestionOpen(question) && !nested(question));
  const earlierCount = earlierChains.length + earlierDecisions.length;
  const stateLabel = (chain: CheckChain) =>
    chain.state === "confirmed" ? "Approved" : chain.state === "problem" ? "Rejected" : chain.state === "answered" ? "Answered" : chain.state === "held" ? `On hold until check ${chain.heldBy!.number} is fixed` : chain.state === "withdrawn" ? "Withdrawn" : chain.state === "superseded" ? "Replaced on another card" : "Waiting";
  const renderCheck = (chain: CheckChain) => {
    const head = heads(chain);
    if (chain.state === "problem") {
      return <div key={head.id}>{renderQuestion(head, (form) =>
        <CompactCheck key={`${head.id}:${head.revision}`} question={head} tone="problem" heading={`${chain.number}. Rejected — waiting for the fix`} form={form} changeable />)}</div>;
    }
    return <div key={head.id} className="space-y-1">
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="font-semibold">{chain.number}.</span><span>{stateLabel(chain)}</span>
      </p>
      {chain.state === "held" ? (
        <details className="opacity-80">
          <DisclosureSummary className="text-xs text-muted-foreground">Answer anyway</DisclosureSummary>
          <div className="mt-2">{renderQuestion(head)}</div>
        </details>
      ) : renderQuestion(head)}
    </div>;
  };
  // Earlier lists checks by round and number, then decisions in the order they were asked.
  const renderEarlierCheck = (chain: CheckChain) => {
    const head = heads(chain);
    const heading = `${flow.rounds.length > 1 ? `Round ${chain.round} · ` : ""}Check ${chain.number} · ${stateLabel(chain)}`;
    return <div key={head.id} className="space-y-1">
      {chain.state === "withdrawn" ? <p className="text-xs font-semibold text-muted-foreground">{heading}</p> : null}
      {renderQuestion(head, chain.state === "withdrawn" ? undefined : (form) =>
        <CompactCheck key={`${head.id}:${head.revision}`} question={head} tone="quiet" heading={heading} form={form} changeable />)}
    </div>;
  };
  if (!adding && !editing && !query.error && !query.data?.length) return null;
  const contents = (
    <section aria-label="Questions" className="mt-5 space-y-3 border-t border-border pt-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Questions</h2>
        {adding || editing ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={saving}
            onClick={closeForm}
          >
            Cancel question
          </Button>
        ) : null}
      </div>
      {oracleThreadId ? <p className="text-xs text-muted-foreground">Oracle: <ActorLabel name="Oracle" threadId={oracleThreadId} /></p> : null}
      {uiOracleThreadId ? <p className="text-xs text-muted-foreground">UI Oracle: <ActorLabel name="UI Oracle" threadId={uiOracleThreadId} /></p> : null}
      {query.error ? (
        <div className="text-sm text-muted-foreground">
          Couldn't load questions.{" "}
          <Button variant="ghost" size="sm" onClick={query.refresh}>
            Retry questions
          </Button>
        </div>
      ) : null}
      {openDecisions.map((question) => renderQuestion(question))}
      {shownRounds.map((round) => (
        <div key={round.round} role="group" aria-label={shownRounds.length > 1 ? `Round ${round.round}` : "Checks"} className="space-y-3">
          {shownRounds.length > 1 ? <h3 className="text-xs font-semibold text-muted-foreground">Round {round.round}</h3> : null}
          {round.chains.map(renderCheck)}
        </div>
      ))}
      {earlierCount ? (
        <details>
          <DisclosureSummary className="text-sm text-muted-foreground">
            Earlier ({earlierCount})
          </DisclosureSummary>
          <div className="mt-3 space-y-3">
            {earlierChains.map(renderEarlierCheck)}
            {earlierDecisions.map((question) => renderQuestion(question))}
          </div>
        </details>
      ) : null}
      {adding || editing ? (
        <form
          className="space-y-3 rounded-md border border-border p-3"
          onSubmit={async (event) => {
            event.preventDefault();
            setSaving(true);
            try {
              const normalizedOptions = options.map((option) => ({
                ...(option.id ? { id: option.id } : {}),
                label: option.label,
                ...(option.recommended !== undefined
                  ? { recommended: option.recommended }
                  : {}),
                ...(option.recommendationReason !== undefined
                  ? { recommendationReason: option.recommendationReason }
                  : {}),
              }));
              if (editing) {
                await rpc.call("updateQuestion", {
                  questionId: editing.id,
                  revision: editing.revision,
                  prompt,
                  mode: multiple ? "multiple" : "single",
                  options: normalizedOptions,
                  reopen,
                  authorName: "You",
                });
              } else {
                await rpc.call("createQuestion", {
                  taskId,
                  prompt,
                  mode: multiple ? "multiple" : "single",
                  options: normalizedOptions.map(({ id, ...option }) => option),
                  kind,
                });
              }
              closeForm();
              query.refresh();
            } catch (error) {
              onError(errorMessage(error));
            } finally {
              setSaving(false);
            }
          }}
        >
          {!editing ? (
            <label className="block text-sm">
              Type
              <select aria-label="Question type" value={kind} disabled={saving}
                onChange={event => {
                  const next = event.target.value as "decision" | "check";
                  setKind(next);
                  setOptions(next === "check"
                    ? [{ label: "Approve" }, { label: "Reject" }]
                    : [{ label: "" }]);
                }}
              >
                <option value="decision">Decision</option>
                <option value="check">Check</option>
              </select>
            </label>
          ) : null}
          <Textarea
            autoFocus
            aria-label="Question"
            placeholder="What needs to be decided?"
            value={prompt}
            maxLength={10_000}
            required
            disabled={saving}
            onChange={(event) => setPrompt(event.target.value)}
          />
          {options.map((value, index) => (
            <div key={index} className="space-y-2">
              <div className="flex items-center gap-2">
                <Input
                  aria-label={`Option ${index + 1}`}
                  placeholder={`Option ${index + 1}`}
                  value={value.label}
                  maxLength={500}
                  required
                  disabled={saving}
                  onChange={(event) =>
                    setOptions((current) =>
                      current.map((option, at) =>
                        at === index
                          ? { ...option, label: event.target.value }
                          : option,
                      ),
                    )
                  }
                />
                <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    aria-label={`Recommend option ${index + 1}`}
                    checked={value.recommended === true}
                    disabled={saving}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setOptions((current) =>
                        current.map((option, at) =>
                          at === index
                            ? {
                                ...option,
                                recommended: checked || undefined,
                                recommendationReason: checked
                                  ? option.recommendationReason
                                  : undefined,
                              }
                            : !multiple && checked
                              ? {
                                  ...option,
                                  recommended: undefined,
                                  recommendationReason: undefined,
                                }
                              : option,
                        ),
                      );
                    }}
                  />
                  Recommend
                </label>
                {options.length > 1 ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={saving}
                    aria-label={`Remove option ${index + 1}`}
                    onClick={() =>
                      setOptions((current) =>
                        current.filter((_, at) => at !== index),
                      )
                    }
                  >
                    Remove
                  </Button>
                ) : null}
              </div>
              {value.recommended ? (
                <Textarea
                  aria-label={`Recommendation reason ${index + 1}`}
                  placeholder="Why this option? (optional)"
                  value={value.recommendationReason ?? ""}
                  maxLength={2000}
                  disabled={saving}
                  onChange={(event) => {
                    const reason = event.target.value;
                    setOptions((current) =>
                      current.map((option, at) =>
                        at === index
                          ? {
                              ...option,
                              recommendationReason: reason.trim()
                                ? reason
                                : undefined,
                            }
                          : option,
                      ),
                    );
                  }}
                />
              ) : null}
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={saving || options.length >= 20}
              onClick={() =>
                setOptions((current) => [...current, { label: "" }])
              }
            >
              Add option
            </Button>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={multiple}
                disabled={saving}
                onChange={(event) => {
                  const checked = event.target.checked;
                  setMultiple(checked);
                  if (!checked) {
                    const first = options.findIndex(
                      (option) => option.recommended,
                    );
                    setOptions((current) =>
                      current.map((option, index) =>
                        index === first
                          ? option
                          : {
                              ...option,
                              recommended: undefined,
                              recommendationReason: undefined,
                            },
                      ),
                    );
                  }
                }}
              />
              Allow multiple answers
            </label>
            {editing?.answeredBy ? (
              <label className="flex items-start gap-2 text-sm text-warning">
                <input
                  type="checkbox"
                  checked={reopen}
                  disabled={saving}
                  onChange={(event) => setReopen(event.target.checked)}
                />
                Clear the saved answer and request a new decision
              </label>
            ) : null}
            <Button
              type="submit"
              size="sm"
              disabled={
                saving ||
                !prompt.trim() ||
                options.some((option) => !option.label.trim()) ||
                Boolean(editing?.answeredBy && !reopen)
              }
            >
              {editing ? "Save question" : "Create question"}
            </Button>
          </div>
        </form>
      ) : null}
    </section>
  );
  return <QuestionClock>{contents}</QuestionClock>;
}
