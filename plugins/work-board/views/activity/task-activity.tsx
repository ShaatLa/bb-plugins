import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import ArrowUp02Icon from "@hugeicons/core-free-icons/ArrowUp02Icon";
import AttachmentIcon from "@hugeicons/core-free-icons/AttachmentIcon";
import File01Icon from "@hugeicons/core-free-icons/File01Icon";
import Notification02Icon from "@hugeicons/core-free-icons/Notification02Icon";
import NotificationOff02Icon from "@hugeicons/core-free-icons/NotificationOff02Icon";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useTasksNavigation } from "../../shell/routes.js";
import { TasksEditor } from "../../editor/tasks-editor.js";
import { AttachmentLinkPreview, WorkBoardMarkdown, useAttachmentLinkPreview } from "../../components/markdown-links";
import { experimental_saveFile, useBbNavigate, useRealtime } from "@get-bb/plugin-sdk/app";
import {
  useMentionItems,
  useTasksQuery,
  useTasksRpc,
} from "../../shell/data.js";
import { useTasksRefresh } from "../../shell/refresh.js";
import { Lightbox } from "../detail/attachments.js";
import {
  AttachmentChip,
  settleStagedUploads,
  stageFiles,
  uploadStagedAttachments,
  useStagedAttachmentRetry,
  type StagedAttachment,
} from "../../components/staged-attachments.js";
import { attachmentDownloadUrl } from "../../shared/attachments.js";
import type {
  Attachment,
  Comment,
  DisplayComment,
  TaskPullRequest,
} from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import { findTaskKeys, withTaskKeyLinks } from "../../shared/task-keys.js";
import { useTaskKeys } from "../../shell/task-keys.js";
import { hasNativeThreadReference, withNativeThreadMentions } from "../../shared/thread-links.js";
import {
  formatFileSize,
  formatRelativeTime,
  splitSystemBody,
  threadLinkKind,
  useNowTick,
} from "./time.js";
import { CommentAuthor } from "./comment-author.js";
import { CommentProviderAvatar } from "./provider-logo.js";
import { EvidenceSection } from "../detail/evidence";
import { useOpenThread } from "../../components/open-thread";
import { BbLink } from "../../components/bb-link";
import { useThreadNames } from "../../components/thread-names";
import { truncateTitle } from "../../shared/first-words.js";
import { noteTime, sessionSegments, systemNote, systemText } from "./system-note.js";
import { THREAD_NAME_MAX } from "./thread-label.js";

interface FeedEntry {
  comment: DisplayComment;
  attachments: Attachment[];
}

export function activityFeedEntries(
  comments: readonly DisplayComment[],
  attachments: readonly Attachment[],
): FeedEntry[] {
  const attachmentsByCommentId = new Map<string, Attachment[]>();
  for (const attachment of attachments) {
    if (attachment.commentId === null) continue;
    const entries = attachmentsByCommentId.get(attachment.commentId);
    if (entries === undefined) {
      attachmentsByCommentId.set(attachment.commentId, [attachment]);
    } else {
      entries.push(attachment);
    }
  }
  return comments.map((comment) => ({
    comment,
    attachments: attachmentsByCommentId.get(comment.id) ?? [],
  }));
}

type ThreadMetadata = Pick<DisplayComment, "threadTitle" | "provider" | "threadAvailable">;

interface FeedCache {
  taskId: string;
  /** `<comments part>|<attachments part>`, read together with the rows it describes. */
  token: string;
  comments: DisplayComment[];
  attachments: Attachment[];
  entries: FeedEntry[];
  /** False while thread metadata is missing because a lookup failed; only that part is retried. */
  complete: boolean;
}

export interface FeedLoadState {
  cache: FeedCache | null;
  /** Sequence of the latest started load: an older load never writes the cache. */
  seq: number;
  /** Set by `comments:changed`: the comment set may have changed in a way the token cannot show (overwrite import). */
  force: boolean;
}

function mergeThreadMetadata(
  entries: readonly FeedEntry[],
  threads: ReadonlyMap<string, ThreadMetadata>,
): FeedEntry[] {
  return entries.map((entry) => {
    const { comment } = entry;
    // System comments can carry a worker's thread id but never show its metadata.
    const metadata =
      comment.kind === "agent" && comment.threadId !== null ? threads.get(comment.threadId) : undefined;
    return metadata ? { ...entry, comment: { ...comment, ...metadata } } : entry;
  });
}

type FeedRpc = { call: (method: any, input: any) => Promise<any> };

/**
 * One load of the activity feed. A refresh caused by an unrelated task edit costs one `commentsRevision` call: the
 * cached feed is returned while the token is unchanged. A cold or changed load fetches the bodies once, publishes them
 * without thread metadata, then adds titles/providers from one `listCommentThreads` call.
 */
export async function fetchActivityFeed(
  rpc: FeedRpc,
  publish: (entries: FeedEntry[]) => void,
  taskId: string,
  state: FeedLoadState,
): Promise<FeedEntry[]> {
  const seq = ++state.seq;
  if (state.force) {
    // Drop the snapshot first: if this reload fails, the next ordinary refresh must not serve the old rows.
    state.force = false;
    state.cache = null;
  }
  const commit = (cache: FeedCache) => {
    if (seq === state.seq) state.cache = cache;
  };
  const withMetadata = async (
    base: Pick<FeedCache, "token" | "comments" | "attachments">,
    baseEntries: FeedEntry[],
  ) => {
    commit({ taskId, ...base, entries: baseEntries, complete: false });
    const { threads, complete } = await rpc.call("listCommentThreads", { taskId });
    const entries = mergeThreadMetadata(
      baseEntries,
      new Map<string, ThreadMetadata>(
        (threads as { threadId: string; threadTitle: string | null; provider: DisplayComment["provider"]; threadAvailable?: boolean }[]).map(
          (thread) => [thread.threadId, { threadTitle: thread.threadTitle, provider: thread.provider, threadAvailable: thread.threadAvailable }],
        ),
      ),
    );
    commit({ taskId, ...base, entries, complete });
    return entries;
  };

  const cached = state.cache?.taskId === taskId ? state.cache : null;
  if (cached) {
    const { revision } = await rpc.call("commentsRevision", { taskId });
    if (revision === cached.token) {
      if (cached.complete) return cached.entries;
      return withMetadata(cached, activityFeedEntries(cached.comments, cached.attachments));
    }
  }
  const [loadedComments, loadedAttachments] = await Promise.all([
    rpc.call("listComments", { taskId, resolveMetadata: false, withRevision: true }),
    rpc.call("listAttachments", { commentsOfTaskId: taskId, withRevision: true }),
  ]);
  const comments = loadedComments.comments as DisplayComment[];
  const attachments = loadedAttachments.attachments as Attachment[];
  const baseEntries = activityFeedEntries(comments, attachments);
  publish(baseEntries);
  return withMetadata(
    { token: `${loadedComments.revision}|${loadedAttachments.revision}`, comments, attachments },
    baseEntries,
  );
}

function useActivityFeed(taskId: string) {
  const state = useRef<FeedLoadState>({ cache: null, seq: 0, force: false });
  const taskIdRef = useRef(taskId);
  taskIdRef.current = taskId;
  // A reconnect or manual refresh may follow a missed `comments:changed`: take a full load, not the token shortcut.
  const { generation } = useTasksRefresh();
  const generationRef = useRef(generation);
  if (generationRef.current !== generation) {
    generationRef.current = generation;
    state.current.force = true;
  }
  useRealtime("comments:changed", (payload) => {
    if ((payload as { taskId?: string }).taskId === taskIdRef.current) state.current.force = true;
  });
  return useTasksQuery<FeedEntry[]>(
    (rpc, publish) => fetchActivityFeed(rpc, publish, taskId, state.current),
    ["comments:changed", "tasks:changed"],
    [taskId],
    { relevantTaskIds: [taskId] },
  );
}

type AgentNotificationTarget =
  | { kind: "ready"; title: string }
  | { kind: "none" }
  | { kind: "unavailable" };

export function agentNotificationTarget(
  comments: readonly DisplayComment[],
): AgentNotificationTarget {
  let latest: DisplayComment | undefined;
  for (let index = comments.length - 1; index >= 0; index -= 1) {
    const comment = comments[index];
    if (comment?.kind === "agent") {
      latest = comment;
      break;
    }
  }
  if (!latest) return { kind: "none" };
  if (latest.threadId === null || latest.threadTitle === null || latest.threadAvailable === false) {
    return { kind: "unavailable" };
  }
  return { kind: "ready", title: latest.threadTitle };
}

function UserAvatar({ name }: { name: string }) {
  const initial = (name.trim()[0] ?? "S").toUpperCase();
  return (
    <span
      aria-hidden
      className="z-[1] mt-px flex size-[22px] shrink-0 items-center justify-center rounded-full bg-attention text-2xs font-bold text-background outline outline-2 outline-background"
    >
      {initial}
    </span>
  );
}

function FileAttachmentCard({ attachment }: { attachment: Attachment }) {
  return (
    <a
      href={attachmentDownloadUrl(attachment.id)}
      download={attachment.fileName}
      onClick={(event) => {
        event.preventDefault();
        void experimental_saveFile({
          url: attachmentDownloadUrl(attachment.id),
          fileName: attachment.fileName,
        });
      }}
      title={`${attachment.fileName} · ${formatFileSize(attachment.sizeBytes)}`}
      className="inline-flex min-w-0 max-w-60 items-center gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs shadow-2xs hover:border-input hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      <span className="flex size-6 shrink-0 items-center justify-center rounded-sm bg-secondary text-muted-foreground">
        <HugeiconsIcon icon={File01Icon} className="size-3.5" />
      </span>
      <span className="min-w-0">
        <span className="block truncate">{attachment.fileName}</span>
        <small className="block text-2xs text-muted-foreground">
          {formatFileSize(attachment.sizeBytes)}
        </small>
      </span>
    </a>
  );
}

function ImageAttachmentFigure({
  attachment,
  onOpenImage,
}: {
  attachment: Attachment;
  onOpenImage: (attachment: Attachment) => void;
}) {
  return (
    <figure className="relative m-0 flex min-w-0 max-w-full flex-col">
      <button
        type="button"
        aria-label={`View ${attachment.fileName}`}
        title={attachment.fileName}
        className="block max-w-[211px] rounded-md focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring @2xl:max-w-[282px]"
        onClick={() => onOpenImage(attachment)}
      >
        <img
          src={attachmentDownloadUrl(attachment.id)}
          alt={attachment.fileName}
          className="h-24 w-auto min-w-15 max-w-full cursor-zoom-in rounded-md border border-border bg-muted object-cover hover:border-input @2xl:h-32 @2xl:min-w-20"
        />
      </button>
      <figcaption
        title={attachment.fileName}
        className="mt-0.5 w-0 min-w-full truncate px-1 text-center text-2xs text-muted-foreground"
      >
        {attachment.fileName}
      </figcaption>
    </figure>
  );
}

export function AttachmentTracks({
  attachments,
  onOpenImage,
}: {
  attachments: Attachment[];
  onOpenImage: (attachment: Attachment) => void;
}) {
  const files = attachments.filter((attachment) => !attachment.isImage);
  const images = attachments.filter((attachment) => attachment.isImage);
  return (
    <div className="mt-1.5">
      {files.length > 0 ? (
        <div className="flex flex-wrap items-start gap-1.5">
          {files.map((attachment) => (
            <FileAttachmentCard key={attachment.id} attachment={attachment} />
          ))}
        </div>
      ) : null}
      {images.length > 0 ? (
        <div
          className={cn(
            "flex flex-wrap items-start gap-x-2.5 gap-y-2",
            files.length > 0 && "mt-2",
          )}
        >
          {images.map((attachment) => (
            <ImageAttachmentFigure
              key={attachment.id}
              attachment={attachment}
              onOpenImage={onOpenImage}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** A stored text with each session reference shown as the session's title; an id is never shown. */
function SessionText({ text, titles, open }: { text: string; titles: ReadonlyMap<string, string>; open: (id: string) => void }) {
  return <>{sessionSegments(text).map((segment, index) => {
    if (typeof segment === "string") return <Fragment key={index}>{segment}</Fragment>;
    const title = titles.get(segment.threadId);
    return title === undefined
      ? <Fragment key={index}>a session</Fragment>
      : <button key={index} type="button" title={title} className="inline p-0 text-left hover:underline" onClick={() => open(segment.threadId)}>{truncateTitle(title, THREAD_NAME_MAX)}</button>;
  })}</>;
}

const noteLink = "underline decoration-subtle-foreground underline-offset-[3px]";

export function SystemEvent({ comment, nowMs, commentIds, onShowComment }: {
  comment: DisplayComment;
  nowMs: number;
  /** The comments of the feed, shown or still under "earlier activity". */
  commentIds?: ReadonlySet<string>;
  onShowComment?: (commentId: string) => void;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const openThread = useOpenThread();
  const titles = useThreadNames(sessionSegments(`${comment.authorName}\n${comment.body}\n${comment.subject ?? ""}`).flatMap((segment) => typeof segment === "string" ? [] : [segment.threadId]));
  const shown = (text: string) => <SessionText text={text} titles={titles} open={openThread} />;
  const note = systemNote(comment);
  const dod = comment.body.startsWith("Definition of done ");
  const dot = <span aria-hidden className={cn("mx-[7px] size-2 shrink-0 rounded-full border-2 border-muted bg-card", note && "mt-1.5")} />;
  if (note) {
    const { evidence } = note;
    const muted = "text-muted-foreground";
    return (
      <div data-comment-id={comment.id} className="relative z-[1] my-2 flex items-start gap-2 text-[0.875rem] leading-[1.45]">
        {dot}
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <div>
            {note.done ? <span className="text-success">✓ </span> : null}
            {shown(note.text)}
            {note.actor ? <> <span className={muted}>by</span> {shown(note.actor)}</> : null}
            {evidence ? <>
              <span className={muted}> · </span>
              {"href" in evidence ? <BbLink className={noteLink} href={evidence.href}>evidence</BbLink>
                : commentIds?.has(evidence.commentId) && onShowComment ? <button type="button" className={noteLink} onClick={() => onShowComment(evidence.commentId)}>evidence</button>
                  : "evidence"}
            </> : null}
            {note.details !== undefined ? <>
              <span className={muted}> · </span>
              <button type="button" aria-expanded={detailsOpen} className={noteLink} onClick={() => setDetailsOpen(!detailsOpen)}>details</button>
            </> : null}
            <span className={muted}> · <time dateTime={comment.createdAt}>{noteTime(comment.createdAt, nowMs)}</time></span>
          </div>
          {note.lines ? <div className="mt-1 space-y-[3px] border-l-2 border-border pl-3">
            {note.lines.map((line, index) => line.removed
              ? <div key={index}><del className={cn(muted, "decoration-subtle-foreground")}>{shown(line.text)}</del></div>
              : <div key={index} className={cn("whitespace-pre-wrap", line.muted && muted)}>{shown(line.text)}</div>)}
          </div> : null}
          {detailsOpen && note.details !== undefined ? <div className="mt-1 whitespace-pre-wrap border-l-2 border-border pl-3">{shown(note.details)}</div> : null}
        </div>
      </div>
    );
  }
  return (
    <div data-comment-id={comment.id} className="relative z-[1] my-2 flex items-center gap-2 text-xs text-muted-foreground">
      {dot}
      <span className={cn("min-w-0", dod ? "whitespace-pre-wrap break-all" : "truncate")}>
        {splitSystemBody(systemText(comment.body), comment.authorName).map(
          (segment, index) =>
            segment.bold ? (
              <span key={index} className="font-medium text-foreground/80">
                {shown(segment.text)}
              </span>
            ) : (
              <span key={index}>{shown(segment.text)}</span>
            ),
        )}
        <span className="text-muted-foreground/70">
          {" · "}
          {dod ? <time dateTime={comment.createdAt}>{new Date(comment.createdAt).toLocaleString()}</time> : formatRelativeTime(comment.createdAt, nowMs)}
        </span>
      </span>
    </div>
  );
}

export function CommentCard({ entry, nowMs }: { entry: FeedEntry; nowMs: number }) {
  const { comment, attachments } = entry;
  const rpc = useTasksRpc();
  const [decisionPending, setDecisionPending] = useState(false);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [decisionDelivery, setDecisionDelivery] = useState<string | null>(null);
  const agent = comment.kind === "agent";
  const navigate = useBbNavigate();
  const navigation = useTasksNavigation();
  const openThread = useOpenThread();
  const [lightbox, setLightbox] = useState<Attachment | null>(null);
  const previewLink = useAttachmentLinkPreview(attachments, setLightbox);
  const editorMentions = /\]\(bb(?:task|thread):\/\//.test(comment.body);
  const mixed = editorMentions && hasNativeThreadReference(comment.body);
  const mentions = editorMentions && !mixed;
  // Plain comments stay host Markdown; the keys of existing cards are linked in the rendered copy only.
  const keys = mentions ? [] : findTaskKeys(comment.body).map((range) => range.key);
  const lookup = useTaskKeys(keys);
  const resolved = new Map(keys.flatMap((key) => { const task = lookup(key); return task ? [[key, task.currentKey] as const] : []; }));
  return (
    <div data-comment-id={comment.id} className="relative mb-3.5 flex gap-2.5">
      {agent ? (
        <CommentProviderAvatar provider={comment.provider} />
      ) : (
        <UserAvatar name={comment.authorName} />
      )}
      {/* Host Markdown tables size their breakout from the nearest query container. */}
      <div className={cn("@container min-w-0 flex-1", comment.decision && "rounded-md border border-primary bg-primary/5 p-2")}>
        <div className="mb-0.5 flex items-baseline gap-1.5 text-xs">
          <CommentAuthor comment={comment} />
          {comment.decision ? <span className="rounded bg-primary px-1 text-primary-foreground">Decision</span> : null}
          {!comment.evidence ? <button type="button" disabled={decisionPending} className="text-muted-foreground underline" onClick={async () => {
            setDecisionPending(true); setDecisionError(null);
            try {
              const result = await rpc.call("setOwnerDecisionComment", { taskId: comment.taskId, commentId: comment.id, decision: !comment.decision });
              setDecisionDelivery(result.delivery.outcome === "skipped" ? null : `Delivery: ${result.delivery.outcome}${result.delivery.reason ? ` (${result.delivery.reason})` : ""}`);
            } catch (error) { setDecisionError(errorMessage(error)); } finally { setDecisionPending(false); }
          }}>{decisionPending ? "Saving…" : comment.decision ? "Unmark decision" : "Mark decision"}</button> : null}
          {agent && comment.presetName ? (
            <span className="rounded-sm bg-secondary px-1 py-px text-2xs font-semibold text-muted-foreground">
              {comment.presetName}
            </span>
          ) : null}
          <time className="text-2xs text-muted-foreground">
            {formatRelativeTime(comment.createdAt, nowMs)}
          </time>
        </div>
        {decisionError ? <div className="text-xs text-destructive">{decisionError}</div> : null}
        {decisionDelivery && !comment.decisionDelivery ? <div className="text-xs text-muted-foreground">{decisionDelivery}</div> : null}
        <AttachmentLinkPreview.Provider value={previewLink}>
        {mentions ? (
          <TasksEditor
            value={comment.body}
            onChange={() => {}}
            readOnly
            variant="comment"
            onOpenThread={(threadId) => openThread(threadId)}
            onOpenUrl={(url) => navigate.openUrl(url)}
            onOpenTask={(taskKey) => navigation.go({ kind: "task", taskKey })}
          />
        ) : (
          <WorkBoardMarkdown
            content={withTaskKeyLinks(withNativeThreadMentions(comment.body, window.location.origin, mixed), resolved)}
            className="text-sm [overflow-wrap:anywhere]"
          />
        )}
        </AttachmentLinkPreview.Provider>
        {attachments.length > 0 ? (
          <AttachmentTracks
            attachments={attachments}
            onOpenImage={setLightbox}
          />
        ) : null}
        {lightbox ? (
          <Lightbox attachment={lightbox} onClose={() => setLightbox(null)} />
        ) : null}
        {comment.decision && comment.decisionDelivery ? (
          <div className="mt-1 text-2xs">Decision delivery: {comment.decisionDelivery.outcome}{comment.decisionDelivery.targetThreadId ? ` to ${comment.decisionDelivery.targetThreadId}` : ""}{comment.decisionDelivery.reason ? ` (${comment.decisionDelivery.reason})` : ""}</div>
        ) : !comment.decision && comment.kind === "user" && comment.notifiedCount > 0 ? (
          <div className="mt-1 flex items-center gap-1 text-2xs font-medium text-success">
            <HugeiconsIcon icon={Notification02Icon} className="size-2.5" />
            notified the last responding agent
          </div>
        ) : null}
      </div>
    </div>
  );
}

interface ComposerProps {
  taskId: string;
  notificationTarget: AgentNotificationTarget;
}

export function CommentComposer({ taskId, notificationTarget }: ComposerProps) {
  const rpc = useTasksRpc();
  const navigate = useBbNavigate();
  const navigation = useTasksNavigation();
  const openThread = useOpenThread();
  const mentionItems = useMentionItems();
  const [body, setBody] = useState("");
  const [notify, setNotify] = useState(true);
  const [decision, setDecision] = useState(false);
  const [decisionDelivery, setDecisionDelivery] = useState<string | null>(null);
  const [decisionTarget, setDecisionTarget] = useState<{ kind: "ready" | "unavailable" | "none"; threadId: string | null; title: string | null } | null>(null);
  const [pendingFiles, setPendingFiles] = useState<StagedAttachment[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const sendingRef = useRef(false);

  const staged = pendingFiles.filter((entry) => entry.status === "staged");
  const canSend = !sending && (body.trim().length > 0 || (!decision && staged.length > 0));

  const removeFile = (id: number) =>
    setPendingFiles((files) => files.filter((entry) => entry.id !== id));

  const retryUpload = useStagedAttachmentRetry(setPendingFiles, () =>
    setError(null),
  );

  const send = async () => {
    if (!canSend || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setError(null);
    setDecisionDelivery(null);
    const text = body.trim();
    try {
      let comment: Comment;
      if (decision) {
        const saved = await rpc.call("createOwnerDecisionComment", { taskId, body: text });
        comment = saved.comment;
        setDecisionDelivery(`Delivery: ${saved.delivery.outcome}${saved.delivery.reason ? ` (${saved.delivery.reason})` : ""}`);
      } else {
        const saved = await rpc.call("createComment", {
          taskId,
          body: text,
          notify: notify && notificationTarget.kind === "ready",
          allowEmptyBody: text.length === 0,
        });
        comment = saved.comment;
        if (saved.delivery) setDecisionDelivery(`Delivery: ${saved.delivery.outcome}${saved.delivery.reason ? ` (${saved.delivery.reason})` : ""}`);
      }
      setBody("");
      setDecision(false);
      const failed = await uploadStagedAttachments(staged, {
        commentId: comment.id,
      });
      setPendingFiles((files) => settleStagedUploads(files, staged, failed));
      if (failed.length > 0) {
        setError(
          `The comment posted, but ${failed.length} attachment${failed.length > 1 ? "s" : ""} failed to upload — retry below.`,
        );
      }
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  return (
    <div className="mt-3.5 rounded-lg border border-border bg-card px-3.5 pb-2.5 pt-3 shadow-2xs transition-colors focus-within:border-input focus-within:ring-1 focus-within:ring-ring">
      <TasksEditor
        value={body}
        onChange={setBody}
        variant="comment"
        placeholder="Leave a comment… @-mention tasks and threads to link them"
        className="min-h-11"
        mentionItems={mentionItems}
        onOpenThread={(threadId) => openThread(threadId)}
        onOpenUrl={(url) => navigate.openUrl(url)}
            onOpenTask={(taskKey) => navigation.go({ kind: "task", taskKey })}
        onSubmit={() => void send()}
        onAttachFiles={(files) =>
          setPendingFiles((current) => [...current, ...stageFiles(files)])
        }
      />
      {pendingFiles.length > 0 ? (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {pendingFiles.map((entry) => (
            <AttachmentChip
              key={entry.id}
              entry={entry}
              onRemove={() => removeFile(entry.id)}
              onRetry={
                entry.status === "failed"
                  ? () => void retryUpload(entry)
                  : undefined
              }
            />
          ))}
        </div>
      ) : null}
      {error ? (
        <div className="mt-2 text-xs text-destructive">{error}</div>
      ) : null}
      {decisionDelivery ? <div className="mt-2 text-xs text-muted-foreground">{decisionDelivery}</div> : null}
      <div className="mt-2 flex items-center gap-1.5">
        <label className="text-xs"><input type="checkbox" checked={decision} onChange={async (event) => { const checked = event.target.checked; setDecision(checked); setDecisionTarget(null); if (checked) { try { setDecisionTarget(await rpc.call("getDecisionTarget", { taskId })); } catch (error) { setError(errorMessage(error)); } } }} /> Decision</label>
        {decision ? <span className="text-xs">{decisionTarget?.kind === "ready" ? `Notify lead: ${decisionTarget.title ?? decisionTarget.threadId}` : decisionTarget?.kind === "unavailable" ? "Lead unavailable" : decisionTarget?.kind === "none" ? "No lead" : "Checking lead…"}</span> : null}
        {!decision ? <AgentNotificationControl
          target={notificationTarget}
          checked={notify}
          onCheckedChange={setNotify}
        /> : null}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(event) => {
            const files = [...(event.target.files ?? [])];
            if (files.length > 0)
              setPendingFiles((current) => [...current, ...stageFiles(files)]);
            event.target.value = "";
          }}
        />
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label="Attach file"
          className="size-6.5 shrink-0 text-muted-foreground"
          onClick={() => fileInputRef.current?.click()}
        >
          <HugeiconsIcon icon={AttachmentIcon} className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="icon"
          aria-label="Comment"
          disabled={!canSend}
          className="size-6.5 shrink-0 rounded-md bg-foreground text-background hover:bg-foreground/90"
          onClick={() => void send()}
        >
          <HugeiconsIcon icon={ArrowUp02Icon} className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}

export function AgentNotificationControl({
  target,
  checked,
  onCheckedChange,
}: {
  target: AgentNotificationTarget;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const enabled = target.kind === "ready";
  const on = enabled && checked;
  const label =
    target.kind === "ready"
      ? `Notify ${target.title}`
      : target.kind === "none"
        ? "No prior agent reply to notify"
        : "Latest responding agent can’t be notified";
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            role="switch"
            aria-checked={on}
            aria-disabled={!enabled}
            aria-label={label}
            onClick={() => {
              if (enabled) onCheckedChange(!checked);
            }}
            className={cn(
              "mr-auto size-6.5 shrink-0",
              on ? "text-foreground" : "text-muted-foreground",
              !enabled &&
                "cursor-not-allowed opacity-60 hover:bg-transparent hover:text-muted-foreground",
            )}
          >
            <HugeiconsIcon
              icon={on ? Notification02Icon : NotificationOff02Icon}
              className="size-3.5"
            />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top">{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

interface TaskActivityProps {
  taskId: string;
  pullRequests?: readonly TaskPullRequest[];
}

export function TaskActivity({ taskId, pullRequests }: TaskActivityProps) {
  const feed = useActivityFeed(taskId);
  const nowMs = useNowTick();
  const [history, setHistory] = useState({ taskId, count: 20 });
  const visibleCount = history.taskId === taskId ? history.count : 20;
  const entries = useMemo(() => feed.data ?? [], [feed.data]);
  const comments = useMemo(() => entries.map((entry) => entry.comment), [entries]);
  const visibleEntries = entries.slice(-visibleCount);
  const commentIds = useMemo(() => new Set(comments.map((comment) => comment.id)), [comments]);
  const section = useRef<HTMLElement>(null);
  const [target, setTarget] = useState<string | null>(null);
  // An evidence link: load the earlier history and open the session group that hide its comment, then scroll to it once it is on screen.
  const showComment = (commentId: string) => {
    const needed = entries.length - entries.findIndex((entry) => entry.comment.id === commentId);
    if (needed > visibleCount) setHistory({ taskId, count: needed });
    setExpanded({ taskId, ids: [...expandedIds, commentId] });
    setTarget(commentId);
  };
  useEffect(() => {
    if (!target) return;
    [...(section.current?.querySelectorAll<HTMLElement>("[data-comment-id]") ?? [])].find((element) => element.dataset.commentId === target)?.scrollIntoView({ behavior: "smooth", block: "center" });
    setTarget(null);
  }, [target]);
  const systemEvent = (comment: DisplayComment) => <SystemEvent key={comment.id} comment={comment} nowMs={nowMs} commentIds={commentIds} onShowComment={showComment} />;
  const [expanded, setExpanded] = useState<{ taskId: string; ids: string[] }>({ taskId, ids: [] });
  const expandedIds = expanded.taskId === taskId ? expanded.ids : [];
  const groups: FeedEntry[][] = [];
  for (const entry of visibleEntries) {
    const isLink = entry.comment.kind === "system" && threadLinkKind(entry.comment.body);
    const last = groups.at(-1);
    if (isLink && last && last[0].comment.kind === "system" && threadLinkKind(last[0].comment.body)) last.push(entry);
    else groups.push([entry]);
  }
  const notificationTarget = useMemo(
    () => agentNotificationTarget(comments),
    [comments],
  );

  return (
    <section aria-label="Activity" ref={section}>
      <EvidenceSection key={taskId} taskId={taskId} comments={comments} pullRequests={pullRequests} />
      <div className="mt-6 border-t border-border-hairline" />
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 pt-4">
        <h2 className="text-sm font-semibold">Activity</h2>
      </div>
      {entries.length > visibleCount ? (
        <div className="mb-3 flex items-center gap-2 text-xs text-muted-foreground">
          <Button size="sm" variant="ghost" onClick={() => setHistory({ taskId, count: visibleCount + 20 })}>
            Show earlier activity
          </Button>
          <span>Showing {visibleEntries.length} of {entries.length}</span>
        </div>
      ) : null}
      <div
        className={cn(
          "relative",
          entries.length > 0 &&
            "before:absolute before:bottom-1.5 before:left-[11px] before:top-1.5 before:w-px before:bg-border-hairline",
        )}
      >
        {feed.error ? (
          <div className="text-xs text-destructive">{feed.error}</div>
        ) : null}
        {entries.length === 0 && !feed.isLoading && !feed.error ? (
          <div className="text-xs text-muted-foreground">No activity yet.</div>
        ) : null}
        {groups.map((group) => {
          const entry = group[0];
          if (group.length === 1) return entry.comment.kind === "system" ? systemEvent(entry.comment) : <CommentCard key={entry.comment.id} entry={entry} nowMs={nowMs} />;
          const id = entry.comment.id;
          const counts = (["attached", "detached", "failed"] as const).map((kind) => ({ kind, count: group.filter((item) => threadLinkKind(item.comment.body) === kind).length })).filter((item) => item.count);
          // Any member counts: an evidence link names its own comment, and earlier history can change which one is first.
          const members = group.map((item) => item.comment.id);
          const open = members.some((member) => expandedIds.includes(member));
          return <div key={id}>
            <button type="button" aria-expanded={open} className="relative z-[1] my-2 flex items-center gap-2 text-xs text-muted-foreground" onClick={() => setExpanded({ taskId, ids: open ? expandedIds.filter((value) => !members.includes(value)) : [...expandedIds, id] })}>
              <span aria-hidden className="mx-[7px] size-2 shrink-0 rounded-full border-2 border-muted bg-card" />
              <span>{open ? "⌄" : "›"} Sessions changed: {counts.map(({ kind, count }) => `${count} ${kind}`).join(", ")} · {formatRelativeTime(group[group.length - 1].comment.createdAt, nowMs)}</span>
            </button>
            {open ? group.map((item) => systemEvent(item.comment)) : null}
          </div>;
        })}
      </div>
      <CommentComposer
        taskId={taskId}
        notificationTarget={notificationTarget}
      />
    </section>
  );
}
