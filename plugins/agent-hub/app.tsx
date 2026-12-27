import { extractLeadingQuote, formatWholeMessageQuote, quoteMatchesAsk } from './reply-message';
import { spawnGateMessageBody } from './spawn-gate-message';
import { slackQuestionId, SlackChannel, SlackMessages } from './slack-question';
import { DesktopNotifier } from './desktop-notifier';
import { useQuestionStack } from './question-stack';
import { AgentHubSettings } from './settings-section';
import { usePreferences } from './use-preferences';
import { registerChatCommands } from './chat-commands';
import './touch.css';
import { watchAgentHubStyles } from './style-scope';
import { MessageCopy, messageLink } from './message-copy';
import { useThreadCommands, commandMention } from './thread-commands';
import { AgentHubContacts } from './contacts';
import { CONTACT_SELECTED, ContactPageProvider, requestJump, threadLink, useContactPage, useContactSelection, useSidebarContacts } from './open-chat';
import { defaultAnswer } from './contract';
import { InfoTab, DiffTab, WorkBoardTab, requestWorkBoardTask, workBoardTask } from './chat-tabs';
import { taskKeyRegex, useWorkBoard } from './task-links';
import { Component, Fragment, createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ErrorInfo, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { definePluginApp, experimental_saveFile, experimental_resolveThreadStatus, experimental_Icon as Icon, experimental_PluginIcon as PluginIcon, experimental_describePromptMention, experimental_PromptMentionIcon as PromptMentionIcon, experimental_ThreadTitleText as ThreadTitleText, experimental_ImageLightbox as ImageLightbox, experimental_ThreadStatusGlyph as ThreadStatusGlyph, Markdown, UrlLink, useRpc, useSdk, experimental_useRpcQuery as useQuery, experimental_useSidebarThreads, experimental_useProviders, experimental_useAppPanel, experimental_usePanelTabs, experimental_useRpcRefresh, useComposer } from '@get-bb/plugin-sdk/app';
import { rpcContract, NOTICE_THREAD, type AgentHubRpcContract, type Item, type ItemAttachment, type View, type Attachment, type SendOptions } from './contract';
import { Inbox, Pools, Avatar, ago, activityAt, conversation, type Entry } from './inbox';
import { defaultChoices } from './answer-choices';
import { answerText, PendingInteractions, QuestionForm, usePendingInteractionRows } from './interactions';
import { ChatComment, COMMENT_EVENT } from './chat-comment';
import { Composer } from './composer';
import { EmptyState, useTransientText, type IconName } from './empty';
import { Button } from './components/ui/button';
import { Input } from './components/ui/input';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from './components/ui/select';
import { WorkLog } from './work-log';
import { RobotLoader, WaitContext } from './robot-loader';
import { noticeChildren } from './mentions';
import { AgentMarkdown } from './inline-vis';
import { deliveryError } from './delivery';
import { useStoredState } from './lib/stored-state';
import { parseInlineComments } from './inline-comments';
import { ComposerThread } from './rich-editor';

if (typeof document !== 'undefined') watchAgentHubStyles(document);

const emptyCopy: Record<View, [IconName, string, string]> = {
  unread: ['MailOpen', 'All caught up', 'New answers will show up here.'],
  waiting: ['Clock', 'Nothing waiting', 'Questions still waiting for an answer show up here.'],
  for_me: ['MessageQuestion', 'No questions for you', 'When an agent asks you something, it shows up here.'],
  pinned: ['Pin', 'Nothing pinned', 'Pin an answer to keep it at hand.'],
  saved: ['Star', 'Nothing saved', 'Use “Save to Agent Hub” on any chat message to keep it here.'],
  all: ['MessageQuestion', 'No answers yet', 'Your questions and the agents’ answers show up here.'],
};
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

// How many files a message carries, for places that do not show them: "2 images, 1 file".
function attachmentsText(attachments: ItemAttachment[]) {
  const images = attachments.filter(attachment => attachment.type === 'localImage').length, files = attachments.length - images;
  return [images && `${images} ${images === 1 ? 'image' : 'images'}`, files && `${files} ${files === 1 ? 'file' : 'files'}`].filter(Boolean).join(', ');
}
function ItemAttachments({ attachments, projectId }: { attachments: ItemAttachment[]; projectId: string | null }) {
  const sdk = useSdk(), [urls, setUrls] = useState<Record<number, string>>({}), [open, setOpen] = useState<number | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const [saveError, setSaveError] = useState('');
  useEffect(() => {
    let active = true;
    const loaded: string[] = [];
    const read = (index: number) => {
      const attachment = attachments[index];
      if (!attachment || attachment.type !== 'localImage') return;
      const owner = attachment.sourceProjectId ?? projectId;
      if (!owner) return;
      void sdk.projects.attachments.read({projectId:owner,path:attachment.path}).then(file => {
        const url = URL.createObjectURL(new Blob([file.bytes as BlobPart], {type:file.mimeType}));
        if (active) { loaded.push(url); setUrls(current => ({...current,[index]:url})); }
        else URL.revokeObjectURL(url);
      }).catch(() => {});
    };
    const targets = container.current?.querySelectorAll<HTMLElement>('[data-answers-image]') ?? [];
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      for (const entry of entries) if (entry.isIntersecting) { observer?.unobserve(entry.target); read(Number((entry.target as HTMLElement).dataset.answersImage)); }
    });
    targets.forEach(target => { if (observer) observer.observe(target); else read(Number(target.dataset.answersImage)); });
    return () => { active = false; observer?.disconnect(); loaded.forEach(url => URL.revokeObjectURL(url)); };
  // Keyed by content: a refetch hands over an equal but new array, which must not revoke the images already shown.
  }, [JSON.stringify(attachments), projectId, sdk]);
  const download = async (attachment: ItemAttachment) => {
    const owner = attachment.sourceProjectId ?? projectId;
    if (!owner) return;
    setSaveError('');
    try {
      const file = await sdk.projects.attachments.read({ projectId: owner, path: attachment.path });
      const outcome = await experimental_saveFile({ fileName: attachment.name ?? attachment.path.split('/').at(-1) ?? 'Attachment', blob: new Blob([file.bytes as BlobPart], { type: file.mimeType }) });
      if (outcome === 'failed') setSaveError('Save failed');
    } catch (cause) { setSaveError(message(cause)); }
  };
  const images = attachments.map((attachment, index) => attachment.type === 'localImage' ? index : -1).filter(index => index >= 0);
  const selected = open === null ? null : attachments[open];
  return <>
    {/* A picture has its box before it loads, so loading one moves nothing in the chat. */}
    <div ref={container} className="mt-2 flex flex-wrap gap-2">{attachments.map((attachment, index) => {
      const name = attachment.name ?? attachment.path.split('/').at(-1) ?? 'Attachment', url = urls[index];
      return attachment.type === 'localImage' ? <button key={index} data-answers-image={index} type="button" aria-label={name} className="flex h-48 w-64 max-w-full items-center justify-center overflow-hidden rounded-lg border border-border-seam" onClick={() => setOpen(index)} disabled={!url}>{url ? <img src={url} alt={name} className="max-h-full max-w-full object-contain" /> : <span title={name} className="truncate px-3 py-2 text-xs">{name}</span>}</button>
        : <a key={index} href="#" download={name} onClick={event => { event.preventDefault(); void download(attachment); }} className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-border-seam px-2.5 py-1.5 text-xs hover:bg-state-hover"><Icon name="File" aria-hidden className="size-4 shrink-0" /><span title={name} className="truncate">{name}</span></a>;
    })}</div>
    {saveError && <p role="alert" className="text-sm text-destructive">{saveError}</p>}
    {selected && <ImageLightbox isOpen imageSrc={urls[open!] ?? null} imageAlt={selected.name ?? 'Attached image'} title={selected.name ?? selected.path.split('/').at(-1) ?? 'Image'} hasMultipleImages={images.length > 1} previousDisabled={open === images[0]} nextDisabled={open === images.at(-1)} onClose={() => setOpen(null)} onPrevious={() => setOpen(images[images.indexOf(open!) - 1] ?? null)} onNext={() => setOpen(images[images.indexOf(open!) + 1] ?? null)} />}
  </>;
}

// A reinstall or reload restarts the plugin server, and queries fail for a moment before the next refetch succeeds;
// an error shows only once it outlasts that window.
export function useSteadyError<E>(error: E | null | undefined, ms = 3000): E | null {
  const [steady, setSteady] = useState(false), failing = !!error;
  // Keyed on failing, not the error object, so a retry that fails again does not restart the wait.
  useEffect(() => { if (!failing) { setSteady(false); return; } const timer = setTimeout(() => setSteady(true), ms); return () => clearTimeout(timer); }, [failing, ms]);
  return steady && error ? error : null;
}
export function useAgentHubBadge() {
  const { data } = useQuery({ contract: rpcContract, method: 'counts', input: {} });
  const { threads } = experimental_useSidebarThreads();
  const failed = new Set(threads.filter(thread => thread.status === 'error' && !thread.isHidden && thread.archivedAt == null).map(thread => thread.id)).size;
  const count = data?.inbox ?? 0;
  const unread = `${count} unread answers and questions for you`;
  if (failed) return { count: failed, tone: 'critical' as const, label: `${failed} failed ${failed === 1 ? 'thread' : 'threads'}${count ? `, ${unread}` : ''}` };
  return count ? { count, label: unread } : null;
}

// chat: render as a conversation exchange (no thread header); markable: offer Mark read (the Inbox marks on open).
// Like Telegram's read cursor: a message is read once its end has reached the screen or was scrolled past. No timer.
const readLists = new WeakMap<HTMLElement, { cards: Map<HTMLElement, { read: () => void; seenOnly: boolean }>; check: () => void; schedule: () => void; frame: number }>();
// seenOnly: a card above the view (opened at the newest, never in sight) is not counted as scrolled past.
function useReadOnView(ref: React.RefObject<HTMLElement | null>, enabled: boolean, onRead: () => void, seenOnly = false) {
  const latest = useRef(onRead); latest.current = onRead;
  useEffect(() => {
    const node = ref.current, root = node?.closest<HTMLElement>('.overflow-auto');
    if (!enabled || !node || !root) return;
    let list = readLists.get(root);
    if (!list) {
      const cards = new Map<HTMLElement, { read: () => void; seenOnly: boolean }>();
      list = { cards, frame: 0, check: () => {}, schedule: () => {} };
      const shared = list;
      shared.check = () => { shared.frame = 0; if (document.visibilityState === 'hidden') return; const { top, bottom } = root.getBoundingClientRect(); for (const [card, { read, seenOnly }] of cards) { const box = card.getBoundingClientRect(); if (box.height > 0 && box.bottom <= bottom && (!seenOnly || box.bottom > top)) { cards.delete(card); read(); } } };
      shared.schedule = () => { if (!shared.frame) shared.frame = requestAnimationFrame(shared.check); };
      root.addEventListener('scroll', shared.schedule, { passive: true }); document.addEventListener('visibilitychange', shared.schedule);
      readLists.set(root, shared);
    }
    list.cards.set(node, { read: () => latest.current(), seenOnly }); list.schedule();
    return () => { list.cards.delete(node); if (!list.cards.size) { cancelAnimationFrame(list.frame); root.removeEventListener('scroll', list.schedule); document.removeEventListener('visibilitychange', list.schedule); readLists.delete(root); } };
  }, [ref, enabled]);
}
// bb's icon set has no double check; drawn in its stroke style (geometry as Lucide's check-check).
// Set by the chat: opens bb's "Editing message" box for one of the owner's sent messages.
// Editing a sent message happens inside its bubble: the target is stable, the live editor comes through its own context
// so typing re-renders only the editor, not every card.
export type ReplyTarget = { quote: string; itemId: string; seq: number | null; threadId: string };
export const ReplyMessageContext = createContext<((target: ReplyTarget) => void) | null>(null);
export const EditSentContext = createContext<{ start: (item: Item) => void; editing: { threadId: string; seq: number } | null; saved?: readonly { threadId: string; seq: number; text: string; files: readonly Attachment[]; state: 'saving' | 'late'; refresh: () => void }[] } | null>(null);
export const SentEditorContext = createContext<ReactNode>(null);
function SentEditor() { return <>{useContext(SentEditorContext)}</>; }
// A chat shares one refresh: a useRpcRefresh in every card subscribes it to fetch state and re-renders it on each fetch.
export const RefreshContext = createContext<(() => void) | null>(null);
// A chat answers its open questions at once: the question leaves the stack and shows answered while bb delivers the reply.
// answered: the question's updatedAt when the owner answered it here; the question stays out of the stack and the history while its row is unchanged (the server changes the row once the answer is recorded or cancelled).
export type Answering = { answered: ReadonlyMap<string, number>; failed: ReadonlyMap<string, string>; answer: (id: string, updatedAt: number) => void; fail: (id: string, error: string) => void };
// A question whose owner answer waits in bb's queue is out of the history until that row is delivered; deleting the row reopens it.
export const awaitsDelivery = (item: Item) => item.kind === 'for_me' && item.status === 'replied' && item.answerSource === 'user' && item.ownerAnswerQueueId !== null;
// queueRowLinks takes at most 500 queue ids and 500 question ids, so the checks go out in batches of one question id and its own queue id each,
// one query per batch (a fixed number of them, so the hooks keep their order); a question that fits no batch shows as its page read it.
const CHECK_BATCH = 500, CHECK_BATCHES = 4;
function useStandingLinks(threadId: string | undefined, batch: readonly (readonly [string, string])[]) {
  const queueKey = [...new Set(batch.map(([, queue]) => queue))].sort().join('\n'), itemKey = batch.map(([id]) => id).join('\n');
  const ids = useMemo(() => queueKey ? queueKey.split('\n') : [], [queueKey]);
  const itemIds = useMemo(() => itemKey ? itemKey.split('\n') : [], [itemKey]);
  return useQuery({ contract: rpcContract, method: 'queueRowLinks', input: { threadId: threadId ?? 'thr_none', ids, itemIds }, enabled: !!threadId && ids.length > 0 });
}
// Pages that stopped refetching keep a question's link as of their read: the server says which links still stand and the question's real state.
// The returned function turns one such row into what the history shows: nothing while its link stands (or while that is unknown) or once the question
// is open again or waits on another queued answer, otherwise the row with its delivered state.
export function useAwaitingResolver(threadId: string | undefined, source: readonly Item[]): (item: Item) => Item[] {
  const awaiting = [...new Map(source.filter(awaitsDelivery).map(item => [item.id, item.ownerAnswerQueueId!] as const))].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const batches = Array.from({ length: CHECK_BATCHES }, (_, index) => awaiting.slice(index * CHECK_BATCH, (index + 1) * CHECK_BATCH));
  const standing = batches.map(batch => useStandingLinks(threadId, batch));
  const settled = !!threadId && standing.every((query, index) => !batches[index]!.length || (query.data && !query.isFetching));
  const links = settled ? new Set(standing.flatMap(query => query.data?.linked ?? [])) : null;
  const states = settled ? new Map(standing.flatMap(query => (query.data?.items ?? []).map(state => [state.id, state] as const))) : null;
  return useMemo(() => (item: Item): Item[] => {
    if (!awaitsDelivery(item)) return [item];
    if (!links) return [];
    if (links.has(item.ownerAnswerQueueId!)) return [];
    const state = states?.get(item.id);
    if (!state) return [item];
    return state.status === 'replied' && !state.ownerAnswerQueueId ? [{ ...item, ownerAnswerQueueId: state.ownerAnswerQueueId, answeredAt: state.answeredAt }] : [];
  }, [...standing.map(query => query.data), ...standing.map(query => query.isFetching)]);
}
// The conversation's agent questions: the owner's answer message quotes its question, which the chat already shows above it.
export const AskQuestionsContext = createContext<readonly string[]>([]);
export function stripMatchingAskQuote(text: string, askQuestions: readonly string[]) {
  const found = extractLeadingQuote(text);
  if (!found || !askQuestions.some(q => quoteMatchesAsk(found.quote, q))) return text;
  return text.slice(found.length).replace(/^(?:[ \t]*\r?\n)+/, '');
}
export const AnsweringContext = createContext<Answering | null>(null);
export { WorkBoardContext, useWorkBoardQuery } from './task-links';

function ReadTicks({ at }: { at: number }) {
  const label = `Read ${new Date(at).toLocaleString()}`;
  return <svg role="img" aria-label={label} viewBox="0 0 24 24" className="size-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round"><title>{label}</title><path d="M18 6 7 17l-5-5" /><path d="m22 10-7.5 7.5L13 16" /></svg>;
}
export const isUnread = (item: Item) => item.dismissedAt === null && item.readAt === null && item.snoozedUntil === null && (((item.kind === 'mine' || item.kind === 'update') && item.status === 'answered') || (item.kind === 'for_me' && item.status === 'open' && item.declinedAt === null) || (item.kind === 'mine' && (item.status === 'waiting' || item.status === 'deferred') && item.failedAt !== null));
/** Whether the chat's last card draws the live work row itself, so that the robot at the chat's end stands back. A deferred
 *  card keeps its robot under the interim reply, which becomes that row only while the session waits. */
export function drawsLiveRow(item: Item, part: 'question' | 'answer' | undefined, waiting: boolean) {
  if (item.kind === 'update') return item.status === 'waiting';
  if (item.kind !== 'mine' || item.dismissedAt !== null) return false;
  if (item.status === 'waiting') return item.failedAt === null && part !== 'question';
  return waiting && item.status === 'deferred' && !!item.interim && part !== 'answer';
}
const SAVED_FLASH = 'bb-plugin-answers:saved-flash';
const PROJECT_CHOICE = 'bb-plugin-answers:task-project';
export function useReadUndo() {
  const rpc = useRpc<AgentHubRpcContract>(), { refresh } = experimental_useRpcRefresh();
  const [undo, setUndo] = useState<{ batch: string; count: number } | null>(null), [expired, setExpired] = useState(false);
  useEffect(() => { if (!undo) return; const timer = setTimeout(() => setUndo(null), 8000); return () => clearTimeout(timer); }, [undo]);
  const record = (result: { batch: string | null; count: number }) => { if (result.batch && result.count) { setUndo({ batch: result.batch, count: result.count }); setExpired(false); } };
  const line = undo && <p role="status" className="px-4 py-2 text-xs">{expired ? 'Undo expired' : `Marked ${undo.count} read`} · <Button variant="ghost" size="sm" onClick={async () => { const result = await rpc.call('undoRead', { batch: undo.batch }); if (result.count) setUndo(null); else setExpired(true); refresh(); }}>Undo</Button></p>;
  return { record, line };
}
// Installed plugins' names and branding icons, listed once per page load: references to a plugin show those, not its id.
type PluginBrand = { id: string; name: string; icon: string | null };
let pluginBrands: Promise<PluginBrand[]> | null = null;
export function usePluginBrands(enabled = true) {
  const sdk = useSdk(), [brands, setBrands] = useState<PluginBrand[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    // Through a promise, so a host without the plugin list (or one that throws) just shows no brands.
    (pluginBrands ??= Promise.resolve().then(() => sdk.plugins.list()).then(r => r.plugins.map(p => ({ id: p.id, name: p.name ?? p.id, icon: p.icon ?? null })), () => { pluginBrands = null; return []; })).then(list => { if (live) setBrands(list); });
    return () => { live = false; };
  }, [enabled]);
  return brands;
}
export function usePluginBrand(id: string | null) {
  const brands = usePluginBrands(!!id);
  return id ? brands.find(brand => brand.id === id) ?? null : null;
}
// A message someone other than the owner or this agent put into the thread has one header: an icon, the sender, an optional verb and
// the time. bb's own rows are the model: "Message from" another thread or a plugin, "… finished"/"failed" for a child, a script's tag.
// The text under the header, without bb's [bb message from …] header, a bb notice's own "@thread:… completed:" line or the sender's own
// leading [tag] (its name or role, which the header already says); a tag that starts with a task key is content and stays, as do links and checkboxes.
export function unlabel(text: string) {
  const rest = text.replace(/^\[bb message from [^\]]*\]\s*/, ''), tag = /^\[([^\]\n]{2,40})\](?![(:])\s+/.exec(rest);
  const body = tag && !/^[A-Z][A-Z0-9]*-\d+/.test(tag[1]!) ? rest.slice(tag[0].length) : rest;
  return text.startsWith('[bb system]') ? body.replace(/^@thread:thr_[\w-]+ (?:completed:?|failed\.?)[ \t]*/gm, '').trim() : body;
}
export const slackItemId = (item: Item) => item.kind === 'update' && item.trigger?.kind === 'plugin' ? slackQuestionId(item.trigger.sourceId, item.question) : null;
// The thread, plugin or script an update comes from; the header (and its timestamp) exists only with one.
const incomingSource = (item: Item) => (item.trigger?.kind === 'system' ? noticeChildren(item.question).ids[0] : null) ?? item.trigger?.sourceId ?? null;
function IncomingHeader({ item, time, extra }: { item: Item; time: ReactNode; extra?: ReactNode }) {
  const { threads } = experimental_useSidebarThreads(), trigger = item.trigger, system = trigger?.kind === 'system' ? noticeChildren(item.question) : null;
  const source = incomingSource(item), brand = usePluginBrand(trigger?.kind === 'plugin' ? source : null);
  const thread = threads.find(t => t.id === source), projectId = thread?.projectId ?? item.projectId, title = thread?.displayTitle ?? thread?.title ?? trigger?.sourceTitle ?? source ?? '';
  const href = source ? `${projectId ? `/projects/${encodeURIComponent(projectId)}` : ''}/threads/${encodeURIComponent(source)}` : '';
  const mention = source ? { kind: 'thread' as const, threadId: source, label: title, ...(projectId ? { projectId } : {}) } : null, look = mention && experimental_describePromptMention(mention);
  const muted = (text: string) => <span className="shrink-0 whitespace-pre text-muted-foreground">{text}</span>;
  const failures = system?.failures ?? 0;
  const childOutcome = failures ? <span className="shrink-0 whitespace-pre font-medium text-destructive">{failures === system?.ids.length ? ' failed' : ` · ${failures} failed`}</span> : muted(' finished');
  const [icon, body]: [IconName | null, ReactNode] = !source ? [null, null]
    // A batch names its children by count; one child is a link to its thread.
    : system ? [failures ? 'CircleX' : 'CircleCheck', system.ids.length > 1 ? <><span className="min-w-0 truncate whitespace-pre font-medium text-foreground opacity-70">{system.ids.length} child threads</span>{childOutcome}</>
      : <><UrlLink href={href} className="min-w-0 cursor-pointer truncate whitespace-pre text-left font-medium text-foreground underline underline-offset-2 opacity-70 focus-visible:outline-none">{title}</UrlLink>{childOutcome}</>]
    : trigger?.kind === 'agent' && mention && look ? ['MessageSquare', <>{muted('Message from ')}<UrlLink href={href} title={look.title} className={`${look.className} min-w-0 bg-surface-raised/50 font-normal no-underline hover:no-underline whitespace-nowrap`}><PromptMentionIcon mention={mention} className="size-3.5 shrink-0 self-center text-muted-foreground" /><span className="truncate"><ThreadTitleText title={title} /></span></UrlLink></>]
    // bb has no plugin pill; a thread pill's look with the plugin's icon reads the same as "Message from" another thread.
    // A plugin that is not installed any more is named by its bare id.
    // A notice is a report its plugin could not hand to the manager: shown in the manager's chat, it must not read as delivered.
    : trigger?.kind === 'plugin' ? ['MessageSquare', <>{item.notice ? <span className="shrink-0 whitespace-pre text-muted-foreground" title="The manager could not take this report, so only you got it">Undelivered report from </span> : muted('Message from ')}<span className={`${experimental_describePromptMention({ kind: 'thread', threadId: source, label: brand?.name ?? source }).className} min-w-0 bg-surface-raised/50 font-normal whitespace-nowrap`}>{brand && <PluginIcon pluginId={brand.id} icon={brand.icon} className="size-3.5 shrink-0 self-center" />}<span className="truncate">{brand?.name ?? source}</span></span></>]
    // A tagged script waking its own thread: bb's automation icon.
    : trigger?.kind === 'other' ? ['Repeat', <span className="min-w-0 truncate whitespace-pre text-foreground/80">{source}</span>] : [null, null];
  if (!body) return null;
  return <div data-update-caption className="flex min-w-0 items-center gap-2 px-2 text-sm leading-5">{icon && <Icon name={icon} aria-hidden className={`size-4 shrink-0 ${failures ? 'text-destructive' : 'text-muted-foreground'}`} />}{(body || time) && <span className={`inline-flex min-w-0 max-w-full items-baseline overflow-hidden whitespace-nowrap ${extra ? 'flex-wrap' : ''}`}>{body}{extra}{time && <span className="shrink-0 whitespace-pre text-muted-foreground [&_time]:text-sm">{body && ' · '}{time}</span>}</span>}</div>;
}
// A run of agent updates that ask nothing, collapsed like bb's "N threads updated" batch row, with a two-line preview of the
// latest on bb's nested-rows rail; expanded, each shows as usual. reveal: a jump or search target that opens the group.
const OPEN_GROUPS = 'bb-plugin-answers:open-update-groups';
const openGroups = (): string[] => { try { const ids = JSON.parse(localStorage.getItem(OPEN_GROUPS) ?? '[]'); return Array.isArray(ids) ? ids : []; } catch { return []; } };
// An update with no reply yet (still being worked on, or one that joined a running turn) previews the message it quotes,
// whoever sent it: another thread, a plugin, a bb notice or a script.
const incomingBody = (item: Item) => unlabel(item.trigger?.kind === 'plugin' && item.trigger.sourceId === 'spawn-gate'
  ? spawnGateMessageBody(item.question) : item.question);
const groupPreview = (item: Item) => item.answer?.trim() ? item.answer : item.trigger ? incomingBody(item) : '';
export function UpdateGroup({ items, reveal, autoOpen, children }: { items: Item[]; reveal?: string | null; autoOpen?: boolean; children: (item: Item) => ReactNode }) {
  // A group is known by its first update, which a newer update joining it does not change; an opened group stays open
  // across chats, screens and reloads (the last 200 are remembered).
  const key = items[0]!.id, [open, setOpenState] = useState(() => !!autoOpen || openGroups().includes(key)), row = useRef<HTMLLIElement>(null), last = items.at(-1)!;
  const setOpen = (value: boolean) => { setOpenState(value); try { localStorage.setItem(OPEN_GROUPS, JSON.stringify([...openGroups().filter(id => id !== key), ...(value ? [key] : [])].slice(-200))); } catch { /* storage unavailable */ } };
  useEffect(() => { if (reveal && items.some(item => item.id === reveal)) setOpen(true); }, [reveal]);
  useEffect(() => { if (autoOpen) setOpen(true); }, [autoOpen]);
  const at = activityAt(last), age = ago(at), previewText = groupPreview(last).replace(/\*\*|`|^#+\s*/gm, '').replace(/\s+/g, ' ').trim();
  // The stack-card look of "Active child threads", so the group stands out from the caption rows around it; the earlier
  // updates open above the latest, like older messages in a chat.
  // Opening shows the latest update whole: its end just above the composer, or its start under the chat's header when it
  // is taller than the view. Cards above it finish rendering (markdown, images) a little later, so this holds briefly.
  const scrollBox = () => { let box = row.current?.parentElement ?? null; while (box && !/(auto|scroll)/.test(getComputedStyle(box).overflowY)) box = box.parentElement; return box; };
  // Closing from the bottom bar keeps the card's end where it was, so the chat below stays put and the group folds upward.
  const anchor = useRef<number | null>(null);
  useLayoutEffect(() => { const bottom = anchor.current, box = scrollBox(); anchor.current = null; if (bottom !== null && box && row.current) box.scrollTop += row.current.getBoundingClientRect().bottom - bottom; }, [open]);
  const showLatest = () => {
    const box = scrollBox();
    if (!box) return;
    const until = Date.now() + 400, hold = () => {
      const latest = row.current?.querySelector('ul')?.lastElementChild as HTMLElement | null | undefined; if (!latest) return;
      const view = box!.getBoundingClientRect(), header = box!.querySelector<HTMLElement>('[data-conversation-header]')?.offsetHeight ?? 0;
      const top = view.top + header, bottom = box!.parentElement?.querySelector<HTMLElement>('[data-composer-stack]')?.getBoundingClientRect().top ?? view.bottom, card = latest.getBoundingClientRect();
      box!.scrollTop += card.height > bottom - top ? card.top - top : card.bottom > bottom ? card.bottom - bottom : card.top < top ? card.top - top : 0;
      if (Date.now() < until) requestAnimationFrame(hold);
    };
    hold();
  };
  const expand = () => { setOpen(true); requestAnimationFrame(showLatest); };
  const grouped = usePreferences().data?.groupBackgroundUpdates !== false;
  if (!grouped) return <>{items.map(item => <Fragment key={item.id}>{children(item)}</Fragment>)}</>;
  return <li ref={row} data-update-group data-history-ids={items.map(item => item.id).join(' ')} className="py-3">
    <div className="group/card overflow-hidden rounded-xl border border-border bg-surface-raised-solid shadow-lift">
      <button type="button" aria-expanded={open} aria-label={`${items.length} background updates`} onClick={() => { if (open) setOpen(false); else expand(); }} className={`flex min-h-9 w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left text-xs text-muted-foreground ${open ? 'hover:bg-state-hover' : 'group-hover/card:bg-state-hover'}`}>
        <Icon name="ListTodo" aria-hidden className="size-3.5 shrink-0" /><span className="min-w-0 truncate font-medium text-foreground">Background updates</span><span className="rounded-full bg-surface-recessed px-1.5 text-2xs">{items.length}</span>
        <time className="shrink-0" dateTime={new Date(at).toISOString()}>{age === 'now' ? 'Just now' : `${age} ago`}</time><span className="flex-1" />
        <Icon name="ChevronDown" aria-hidden className={`size-4 shrink-0 transition-transform ${open ? '' : '-rotate-90'}`} />
      </button>
      {open ? <><ul className="@container divide-y divide-border-seam border-t border-border-hairline bg-background px-2 [&_[data-bubble-row]]:mr-2">{items.map(item => <Fragment key={item.id}>{children(item)}</Fragment>)}</ul>
        {/* bb's queue-card collapse bar: a long open group can be closed from its end, folding toward its header. */}{/* px-2 plus the agent text's own px-2 put the text as far in as the card sits in the chat; right-aligned bubbles lack that inner padding, so they get it; the list is a query container so bb's wide tables, which break out up to 100cqw - 2rem, stay inside the card. */}
        <button type="button" aria-label="Collapse background updates" className="flex min-h-[1.875rem] w-full cursor-pointer items-center justify-center border-t border-border-hairline text-muted-foreground hover:bg-state-hover hover:text-foreground" onClick={() => { anchor.current = row.current?.getBoundingClientRect().bottom ?? null; setOpen(false); }}><Icon name="ChevronUp" aria-hidden className="size-3.5" /></button></> : <p className="cursor-pointer px-3 pb-2 text-sm text-muted-foreground group-hover/card:bg-state-hover" onClick={expand}><span className="line-clamp-2 break-words"><UserText threadId={last.threadId} text={previewText} /></span></p>}
    </div>
  </li>;
}
// An agent question closed without an answer (the owner chose Won’t reply, or the agent withdrew it) folds in the chat into one
// line in the Background updates card's look, its state written as past so it does not read as a button; a click opens it read-only.
export const closedQuestion = (item: Item) => item.kind === 'for_me' && item.status === 'open' && (item.declinedAt !== null || (item.dismissedAt !== null && item.answerSource === 'agent'));
function ClosedQuestion({ item, time }: { item: Item; time: ReactNode }) {
  const [open, setOpen] = useState(false), withdrawn = item.dismissedAt !== null;
  // The question text already numbers the parts of a form, so each part's choices follow under its number.
  const parts: [string, string[]][] = item.questions ? item.questions.map((part, i) => [item.questions!.length > 1 ? `${i + 1}. ` : '', (part.options ?? []).map(option => option.description ? `${option.label} (${option.description})` : option.label)]) : [['', item.options ?? []]];
  return <li className="py-3">
    <div className="group/card overflow-hidden rounded-xl border border-border bg-surface-raised-solid shadow-lift">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex min-h-9 w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left text-xs text-muted-foreground hover:bg-state-hover">
        <Icon name="MessageSquare" aria-hidden className="size-3.5 shrink-0" /><span className="min-w-0 truncate font-medium text-foreground">{echoLine(item.question) || 'Question'}</span>
        <span className="shrink-0 whitespace-nowrap">{withdrawn ? 'Withdrawn by the agent' : 'You chose Won’t reply'}</span>{time}<span className="flex-1" />
        <Icon name="ChevronDown" aria-hidden className={`size-4 shrink-0 transition-transform ${open ? '' : '-rotate-90'}`} />
      </button>
      {open && <div className="space-y-2 border-t border-border-hairline bg-background px-3 py-2 text-sm">
        <div data-agent-body data-item={item.id} data-seq={item.questionSeq ?? undefined}><AgentMarkdown content={item.question} threadId={item.threadId} /></div>
        {parts.map(([n, options]) => options.length > 0 && <p key={n} className="text-muted-foreground">{n}Choices: {options.join(' · ')}</p>)}
        {withdrawn && item.note && <p className="whitespace-pre-wrap text-muted-foreground">Reason: <UserText threadId={item.threadId} text={item.note} /></p>}
        <span className="flex text-muted-foreground opacity-60 transition-opacity hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100"><MessageCopy small link text={messageLink(item.projectId, item.threadId, item.questionSeq)} /></span>
      </div>}
    </div>
  </li>;
}
// part: a late answer split from its question (see conversation in inbox.tsx); onJump scrolls to the other part's history id.
// bb's own failed-turn row: the title, a red mono "error" label and, when the reason says more, a chevron that opens it in a bordered mono box.
function FailedTurnError({ title, reason, onRetry }: { title?: string | null; reason: string | null; onRetry?: () => void }) {
  const [open, setOpen] = useState(false);
  const detail = !!title && !!reason && reason !== title;
  return <div className="px-2">
    <div className="flex items-center gap-1.5 text-sm">
      <span className="min-w-0 break-words text-foreground">{title || reason || 'Turn failed'}</span>
      {detail ? <button type="button" aria-expanded={open} className="flex items-center gap-1 rounded-sm" onClick={() => setOpen(!open)}><span className="font-mono text-destructive">error</span><Icon name={open ? 'ChevronDown' : 'ChevronRight'} aria-hidden className="size-3.5 text-muted-foreground" /></button> : <span className="font-mono text-destructive">error</span>}
      {onRetry && <Button size="sm" variant="ghost" onClick={onRetry}>Retry</Button>}
    </div>
    {detail && open && <div className="mt-1.5 whitespace-pre-wrap break-words rounded-md border border-border-seam px-3 py-2 font-mono text-xs text-muted-foreground">{reason}</div>}
  </div>;
}
export function ItemCard({ item, members, late, live = true, chat = false, markable = !chat, autoRead = false, seenOnly = false, replyToOwn = true, part, paired, onJump, compact = false, open }: { item: Item; members?: Item[]; late?: Item[]; live?: boolean; chat?: boolean; markable?: boolean; autoRead?: boolean; seenOnly?: boolean; replyToOwn?: boolean; part?: 'question' | 'answer'; paired?: boolean; onJump?: (id: string) => void; compact?: boolean; open?: { href: string; label: string; onClick?: () => void } }) {
  const rpc = useRpc<AgentHubRpcContract>();
  // Agent Hub's own writes refresh through the server's realtime invalidation; a reply goes to bb's thread, so it refreshes here.
  const refresh = useContext(RefreshContext) ?? experimental_useRpcRefresh().refresh;
  const editSent = useContext(EditSentContext);
  const replyMessage = useContext(ReplyMessageContext), asks = useContext(AskQuestionsContext);
  const ownText = (text: string) => chat && !compact ? stripMatchingAskQuote(text, asks) : text;
  const group = members?.length ? members : [item], last = group.at(-1)!;
  const inEdit = !!editSent?.editing && item.kind === 'mine' && editSent.editing.threadId === item.threadId && editSent.editing.seq === item.questionSeq && group.length === 1;
  const saved = item.kind === 'mine' && group.length === 1 ? editSent?.saved?.find(edit => edit.threadId === item.threadId && edit.seq === item.questionSeq) ?? null : null;
  // An earlier question answered by this message: the owner's bubble, clamped and muted, that jumps to where it was asked.
  // A question answered here but asked further up: a slim muted one-line bubble on the owner's side (its first line and any
  // files), without time or buttons; a click goes to the question.
  const echo = (member: Item) => <button key={`echo-${member.id}`} type="button" title="Go to the question" className={`${userBubble.replace("text-foreground", "text-muted-foreground").replace("py-2.5", "py-1.5")} flex cursor-pointer items-center gap-1.5 text-left hover:text-foreground`} onClick={() => onJump?.(member.id)}><Icon name="ArrowTurnBackward" aria-hidden className="size-3.5 shrink-0" /><span className="min-w-0 truncate [&_a]:pointer-events-none"><UserText threadId={member.threadId} text={echoLine(ownText(member.question))} prefixes={workBoard?.projects.map(p => p.prefix)} /></span>{member.attachments.length > 0 && <span className="shrink-0">· {attachmentsText(member.attachments)}</span>}</button>;
  const [menu, setMenu] = useState<'main' | 'snooze' | 'task' | 'robot' | null>(null), moreButton = useRef<HTMLButtonElement>(null), menuBox = useRef<HTMLDivElement>(null), robotButton = useRef<HTMLButtonElement>(null);
  // The menu is portaled out of scrolling, clipping cards (Questions, the stack above the composer), so it follows its button.
  const [menuAt, setMenuAt] = useState<{ left: number; top?: number; bottom?: number } | null>(null);
  useEffect(() => {
    if (!menu) return;
    // The robot opens its own one-item menu under itself; the rest follow the More button.
    const anchor = menu === 'robot' ? robotButton.current : moreButton.current;
    const place = () => { const r = anchor?.getBoundingClientRect(); if (r) { const left = Math.max(8, Math.min(r.left, window.innerWidth - 200)); setMenuAt(r.top > 240 ? { left, bottom: window.innerHeight - r.top + 4 } : { left, top: r.bottom + 4 }); }; };
    const close = (event: Event) => { if (!menuBox.current?.contains(event.target as Node) && !(event.type === 'pointerdown' && anchor?.contains(event.target as Node))) setMenu(null); };
    place(); window.addEventListener('scroll', close, true); window.addEventListener('resize', place); document.addEventListener('pointerdown', close, true);
    return () => { window.removeEventListener('scroll', close, true); window.removeEventListener('resize', place); document.removeEventListener('pointerdown', close, true); setMenuAt(null); };
  }, [menu]);
  const workBoard = useWorkBoard();
  const askable = answerable(item);
  const [expanded, setExpanded] = useState(false);
  const question = useRef<HTMLDivElement>(null);
  const [clamped, setClamped] = useState(false);
  // Offer Expand only when the clamp actually hides text.
  useEffect(() => {
    const node = question.current;
    if (!node) return;
    const measure = () => setClamped(node.scrollHeight > node.clientHeight + 1);
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(node);
    return () => observer?.disconnect();
  }, [item.question]);
  const suggested = part !== 'question' && askable && !item.threadDeleted && !item.questions && item.options === null
    ? defaultChoices(item.question) : undefined;
  const [replyMode, setReplyMode] = useState<'manual' | 'closed'>();
  const manualReply = replyMode === 'manual';
  const replying = manualReply || (replyMode === undefined && suggested?.options.length === 0);
  const replyBox = useRef<HTMLDivElement>(null);
  // Focus alone leaves the reply box under the conversation's sticky bottom composer; scroll it clear.
  useEffect(() => {
    const node = replyBox.current; if (!manualReply || !node) return;
    const sticky = node.closest('.overflow-auto')?.querySelector<HTMLElement>('.sticky.bottom-0')?.offsetHeight ?? 0;
    node.style.scrollMarginBottom = `${sticky + 8}px`; node.scrollIntoView?.({ block: 'nearest' });
  }, [manualReply]);
  const [text, setText] = useState(''), [files, setFiles] = useState<Attachment[]>([]);
  const [pending, setPending] = useState(false);
  const sending = useRef(false);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState(''), [savedOwn, setSavedOwn] = useState(false), answering = useContext(AnsweringContext);
  async function act(write: () => Promise<unknown>) {
    setError('');
    try { await write(); } catch (cause) { setError(message(cause)); }
  }
  async function reply(options?: SendOptions, quick?: string) {
    if (sending.current || !(quick ?? text).trim()) return;
    sending.current = true;
    setPending(true); setError(''); setFeedback('');
    const early = item.kind === 'for_me' && !options ? answering : null;
    early?.answer(last.id, last.updatedAt);
    try {
      const result = await rpc.call('reply', { id: last.id, text: quick ?? text, ...(files.length ? { attachments: files } : {}), ...(options ? { send: options } : {}) });
      refresh(); setFeedback(options?.mode === 'draft' ? 'Draft saved' : options?.sendAt ? 'Scheduled' : result.delivery === 'sent' ? 'Sent' : 'Queued'); setText(''); setFiles([]); setReplyMode('closed');
    } catch (cause) {
      setError(deliveryError(cause)); early?.fail(last.id, deliveryError(cause));
    } finally { sending.current = false; setPending(false); }
  }
  const seq = item.kind === 'for_me' ? item.questionSeq : last.answerSeq ?? last.questionSeq;
  // A thread-less notice lives on a placeholder id: nothing links to it. A long report arrives as a preview; the full text loads on request.
  const placeholder = item.threadId === NOTICE_THREAD, [fullText, setFullText] = useState<string | null>(null);
  const fullButton = item.notice?.truncated && fullText === null && <Button size="sm" variant="ghost" className="mx-2 h-auto min-h-8 py-1 text-xs text-muted-foreground" onClick={() => void act(async () => setFullText((await rpc.call('noticeBody', { id: item.id })).markdown))}>Show full report</Button>;
  // BB's message routes use the project prefix when the thread belongs to a project.
  const href = `${item.projectId ? `/projects/${encodeURIComponent(item.projectId)}` : ''}/threads/${encodeURIComponent(item.threadId)}${seq === null ? '' : `?msg=${seq}`}`;
  const minutes = Math.max(0, Math.floor((Date.now() - item.createdAt) / 60000));
  const age = minutes < 1 ? 'Just now' : minutes < 60 ? `${minutes}m ago` : minutes < 1440 ? `${Math.floor(minutes / 60)}h ago` : `${Math.floor(minutes / 1440)}d ago`;
  // Same look as bb chat: my message is a recessed bubble on the right, the agent's text has no background.
  const userBubble = 'max-w-full rounded-xl border border-border-seam bg-surface-recessed px-4 py-2.5 text-sm leading-relaxed text-foreground';
  const agentText = 'w-full px-2 text-sm leading-relaxed';
  // An incoming message (not the owner's, not this agent's) is drawn as a quote under its header; the agent's reply to it is a separate agent message.
  const slack = slackItemId(item);
  const incoming = chat && item.kind === 'update' && !!item.trigger && !slack, quoteText = incoming ? incomingBody(item).trim() : '';
  const bare = chat && item.kind === 'update' && !item.answer, hasHeader = item.kind === 'update' && !!incomingSource(item), hasQuote = !!(quoteText || item.question.trim());
  const iconProps = (text: string) => ({ 'aria-label': text, title: text, variant: 'ghost' as const, className: 'size-6 px-0 [&_[data-icon-root]]:size-[13px] [@media(hover:none)]:size-8' });
  // In the chat every clamped body (owner bubble, agent text, incoming quote) expands from this icon at the left of its message's action row.
  const expandButton = (clamped || expanded) && <Button size="sm" {...iconProps(expanded ? 'Show less' : 'Show more')} data-preserve-message-top aria-expanded={expanded} onClick={() => setExpanded(!expanded)}><Icon name={expanded ? 'ChevronUp' : 'ChevronDown'} aria-hidden /></Button>;
  const wholeReply = (text: string, itemId: string, seq: number | null) => chat && replyMessage && !placeholder && !item.threadDeleted && text.trim() && <Button size="sm" {...{ ...iconProps('Reply to message'), title: 'Reply' }} onClick={() => replyMessage({ quote: formatWholeMessageQuote(text, { threadId: item.threadId, seq }), itemId, seq, threadId: item.threadId })}><Icon name="ArrowTurnBackward" aria-hidden /></Button>;
  // Always visible on touch screens, where there is no hover.
  const rowFade = 'text-muted-foreground opacity-60 transition-opacity hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100';
  const unread = group.some(isUnread), card = useRef<HTMLLIElement>(null);
  // Telegram-style status: a dot while the answer is new, a double check once read.
  const readMark = unread ? <span className="size-1.5 rounded-full bg-foreground/70" aria-label="Unread" /> : group.every(member => member.readAt !== null) && (last.kind === 'mine' || (last.kind === 'update' && last.asks)) && last.status === 'answered' ? <ReadTicks at={last.readAt!} /> : null;
  useReadOnView(card, autoRead && unread && part !== 'question', () => void act(() => rpc.call('markRead', { ids: group.filter(isUnread).map(member => member.id) })), seenOnly);
  // "Done" said different things per item; name what dismissing actually does, and offer it only where it does something.
  const dismiss: [string, IconName] | null = item.dismissedAt !== null || (item.kind === 'for_me' && item.declinedAt !== null) ? null
    : item.kind === 'mine' && (item.status === 'waiting' || item.status === 'deferred') ? ['Stop waiting', 'X']
    // A question filed from the agent's plain text may be rhetorical: the owner dismisses it as not a question.
    : item.kind === 'for_me' && item.status === 'open' ? [item.chatAsked ? 'Not a question' : 'Won’t reply', 'X']
    : item.kind === 'saved' ? ['Remove from Saved', 'Trash2'] : null;
  // Closing an open question without an answer sits with its choices, muted so it reads quieter than them and is not mistaken for one.
  const declinedOpen = item.status === 'open' && item.dismissedAt === null && item.declinedAt !== null;
  const decline = askable && dismiss && <Button size="sm" variant="outline" className="h-auto min-h-8 py-1 text-muted-foreground" disabled={pending} onClick={() => void act(async () => { for (const member of group) await rpc.call('setDismissed', { id: member.id, dismissed: true }); })}>{dismiss[0]}</Button>;
  // In the chat the robot stands for a pending answer (waiting, or deferred with an interim) and carries Stop waiting.
  // Only the chat's last card carries a robot (live = false further up); a pending card above keeps Stop waiting in More.
  const interimShown = part !== 'answer' && !!item.interim, answeredHere = interimShown && part !== 'question' && !!item.answer;
  const robot = chat && live && item.kind === 'mine' && item.dismissedAt === null && ((item.status === 'waiting' && item.failedAt === null) || (item.status === 'deferred' && !!item.interim));
  const waiting = !!useContext(WaitContext), liveRow = chat && live && drawsLiveRow(item, part, waiting);
  const robotProps = { ref: robotButton, type: 'button' as const, 'aria-haspopup': 'menu' as const, 'aria-expanded': menu === 'robot', className: 'cursor-pointer rounded-md', onClick: () => setMenu(menu === 'robot' ? null : 'robot') };
  // bb's own working spinner while the answer is pending; a failed turn shows its own notice instead.
  const replyButton = item.kind !== 'saved' && item.kind !== 'update' && !item.threadDeleted && (item.kind !== 'mine' || replyToOwn) && <Button size="sm" {...iconProps('Reply')} disabled={pending || (item.kind === 'for_me' && item.status === 'replied')} aria-expanded={replying} onClick={() => setReplyMode(replying ? 'closed' : 'manual')}><Icon name="ArrowTurnBackward" aria-hidden /></Button>;
  const status = item.status === 'waiting' && item.failedAt === null && item.dismissedAt === null ? <span title="Waiting for the answer" className="inline-flex items-center text-muted-foreground"><RobotLoader label="Waiting for the answer" /></span> : item.status;
  const time = <time className="text-xs text-muted-foreground" dateTime={new Date(item.createdAt).toISOString()}>{age}</time>;
  const agentBody = (content: string, seq: number | null) => <div className={agentText} data-agent-body data-item={item.id} data-seq={seq ?? undefined}><AgentMarkdown content={content} threadId={item.threadId} />{/* Bodies with an action row below copy from there; interim replies and lone question parts have none. */}{(!!item.interim && content === item.interim || part === 'question') && <span className="flex items-center gap-0.5 text-muted-foreground opacity-60"><MessageCopy small text={content} />{seq !== null && <MessageCopy small link text={messageLink(item.projectId, item.threadId, seq)} />}</span>}</div>;
  const interimRobot = <button {...robotProps} title="Interim reply: the agent is still working and will report back"><RobotLoader className="h-8" label="Interim reply, work in progress" /></button>;
  const interimReply = interimShown && item.interim && <div className="space-y-1">{/* While the final answer is still owed, a walking robot under the interim reply says the work goes on (where the answer will come); afterwards a clock marks the reply as interim. */}
      {item.status === 'deferred' && robot ? <>{agentBody(item.interim, item.interimSeq)}{liveRow
        ? <div className="px-2 text-muted-foreground opacity-60 transition-opacity hover:opacity-100 has-[[aria-expanded=true]]:opacity-100 has-[[data-wait=approval]]:opacity-100"><WorkLog threadId={item.threadId} turnId={item.turnId} sourceSeqStart={item.questionSeq} startedAt={item.createdAt} live>{interimRobot}</WorkLog></div>
        : <span className="flex w-fit px-2 text-muted-foreground opacity-60 transition-opacity hover:opacity-100 has-[[aria-expanded=true]]:opacity-100">{interimRobot}</span>}</> : <>{/* Under "Answered below" that line already says this reply was not the answer, so the clock would only repeat it; once the
        question is settled (the owner marked it answered) the reply is the last word and nothing is owed. */}{part !== 'question' && !answeredHere && item.status !== 'answered' && <span title="Interim reply" className="flex w-fit px-2 text-muted-foreground"><Icon name="Clock" aria-label="Interim reply" className="size-3.5" /></span>}{agentBody(item.interim, item.interimSeq)}</>}</div>;
  if (chat && !compact && part !== 'answer' && closedQuestion(item)) return <ClosedQuestion item={item} time={time} />;
  // Nothing to draw: no header, quote, reply, interim or failure.
  if (chat && item.kind === 'update' && !hasHeader && !hasQuote && !item.answer && !item.interim && item.failedAt === null && item.interruptedAt == null) return null;
  return <li ref={card} data-item-id={item.id} data-paired={chat && !compact && paired ? true : undefined} data-pending-title={item.kind === 'for_me' && item.status === 'open' ? item.question : undefined} data-history-ids={part && group.map(member => part === 'answer' ? `${member.id}:answer` : member.id).join(' ')} className={compact ? 'group space-y-1.5 py-2' : chat ? `group space-y-3 py-5${paired ? ' pt-0' : ''}` : 'group space-y-3 rounded-xl border border-border-seam p-4'}>
    {!chat && <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-2 text-xs text-muted-foreground">
      <h2 className="min-w-0 truncate text-sm font-medium text-foreground">{item.notice ? item.question : item.threadTitle ?? 'Untitled thread'}</h2>
      {item.projectName && <span>{item.projectName}</span>}
      <span className="flex-1" />
      {item.status !== 'answered' && <span>{status}</span>}
      {time}
      {item.threadDeleted && <span>Thread deleted</span>}
    </div>}
    {item.kind === 'for_me' ? <div className="space-y-1">
      {/* The time sits in the action row, as under the owner's messages; this row only carries labels and the link out. */}
      {((item.status === 'open' && item.deadlineAt !== null) || (item.status === 'replied' && item.answerSource === 'agent') || item.urgency === 'blocking' || item.chatAsked || (item.dismissedAt !== null && item.answerSource === 'agent') || declinedOpen || (!!open && !item.threadDeleted)) && <div className="flex min-h-8 items-center gap-2 pl-2 text-xs text-muted-foreground">{item.status === 'open' && item.deadlineAt !== null && <Deadline item={item} />}{item.status === 'replied' && item.answerSource === 'agent' && <span>Defaulted</span>}{item.urgency === 'blocking' && <span>Blocking</span>}{item.chatAsked && <span title="The agent asked this in its reply text, not through Agent Hub" className="inline-flex items-center gap-1"><Icon name="MessageSquare" aria-hidden className="size-3" />Asked in chat</span>}{item.dismissedAt !== null && item.answerSource === 'agent' && <span title="The agent withdrew this question; its reason is below">Withdrawn</span>}{declinedOpen && <span title="You chose not to reply; the question stays open for the agent">Won’t reply</span>}<span className="flex-1" /><span className="opacity-60 transition-opacity hover:opacity-100 focus-within:opacity-100">{/* Only outside the chat it leads anywhere: in the chat the conversation is already open. */}{open && !item.threadDeleted && <Button asChild size="sm" {...iconProps(open.label)}><UrlLink href={open.href} onClick={event => { if (open.onClick) { event.preventDefault(); open.onClick(); } }}><Icon name="ExternalLink" aria-hidden /></UrlLink></Button>}</span></div>}
      {/* A question of several parts still to answer shows each prompt in its form's tabs, so its text above would only repeat them. */}
      {!(askable && (item.questions?.length ?? 0) > 1) && <div ref={question} className={expanded ? '' : 'line-clamp-6'}>{agentBody(item.question, item.questionSeq)}</div>}
      {chat && (clamped || expanded) && <Button variant="ghost" size="sm" className="px-2" data-preserve-message-top aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Collapse question' : 'Expand question'}</Button>}
    </div> : item.kind === 'update' ? <><IncomingHeader item={slack ? { ...item, trigger: { ...item.trigger!, sourceId: 'slack' } } : item} time={chat ? time : null} extra={slack && <SlackChannel id={slack} />} />
      {slack && <SlackMessages id={slack} />}
      {/* The quote has no header text: bb's [bb message from …] header, a notice's own line and a sender's leading [tag] are already in the header. */}
      {quoteText && <div data-agent-message className="ml-3 mr-2 border-l-2 sm:ml-8 border-border-seam pl-3 text-sm text-muted-foreground"><div ref={question} className={`break-words ${expanded ? '' : '[&_p]:my-0 line-clamp-3'}`}><AgentMarkdown sent content={quoteText} threadId={item.threadId} /></div></div>}
      {chat && hasQuote && <div className={`flex items-center gap-0.5 px-1 ${rowFade}`}>{!hasHeader && bare && <span className="pr-1">{time}</span>}{expandButton}{!slack && wholeReply(quoteText || item.question, item.id, item.questionSeq)}{!placeholder && <MessageCopy small link text={messageLink(item.projectId, item.threadId, item.questionSeq)} />}</div>}
    </> : part === 'answer' ? <div className="ml-auto flex w-fit min-w-0 max-w-[85%] sm:max-w-[70%] flex-col items-end gap-1">{group.map(echo)}</div> : <div className={`ml-auto flex ${inEdit ? 'w-full' : 'w-fit'} max-w-[85%] sm:max-w-[70%] flex-col items-end gap-1`}>
      {late?.map(echo)}
      {group.map(member => inEdit && member === item ? <div key={member.id} data-sent-message-inline-editor className="w-full"><SentEditor /></div> : <div key={member.id} className={`${userBubble} ${saved && member === item ? 'opacity-70' : ''}`}>{(shown => <>{shown.text && <div ref={member === item ? question : undefined} className={`break-words ${expanded ? '' : 'line-clamp-6 [&_blockquote]:line-clamp-3'}`}><InlineCommentText threadId={member.threadId} text={shown.text} /></div>}{shown.files.length > 0 && <ItemAttachments attachments={[...shown.files]} projectId={member.projectId} />}</>)(saved && member === item ? { text: saved.text, files: saved.files } : { text: ownText(member.question), files: member.attachments })}</div>)}
      {saved && <div role="status" data-sent-edit-state className="flex items-center gap-2 text-xs text-muted-foreground">{saved.state === 'late' ? <>Saved, not shown yet<Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={saved.refresh}>Refresh</Button></> : 'Saving…'}</div>}
      {/* bb's row under the owner's own message: time, then Copy and Save, shown on hover (always on touch screens). */}
      {chat && <div className="flex items-center gap-[13px] text-muted-foreground">{time}<span className="flex items-center gap-0.5 opacity-60 transition-opacity hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
        {expandButton}
        {item.kind === 'mine' && wholeReply(group.map(member => member.question).filter(Boolean).join('\n\n'), last.id, item.questionSeq)}
        <MessageCopy small text={group.map(member => member.question).filter(Boolean).join('\n\n')} />
        <MessageCopy small link text={messageLink(item.projectId, item.threadId, item.questionSeq)} />
        {item.kind === 'mine' && group.every(member => member.questionSeq !== null) && <Button size="sm" {...iconProps(savedOwn ? 'Saved to Agent Hub' : 'Save to Agent Hub')} className="size-6 px-0 [&_[data-icon-root]]:size-[13px] [@media(hover:none)]:size-8" onClick={() => void act(async () => { for (const member of group) await rpc.call('save', { threadId: member.threadId, seq: member.questionSeq!, role: 'user', text: member.question }); setSavedOwn(true); })}><Icon name={savedOwn ? 'Check' : 'Star'} aria-hidden /></Button>}
        {editSent && item.kind === 'mine' && group.length === 1 && item.questionSeq !== null && !item.threadDeleted && <Button size="sm" {...iconProps('Edit message')} aria-pressed={inEdit} className="size-6 px-0 [&_[data-icon-root]]:size-[13px] [@media(hover:none)]:size-8" onClick={() => editSent.start(item)}><Icon name="Edit" aria-hidden /></Button>}
      </span></div>}
    </div>}
    {!chat && (clamped || expanded) && <Button variant="ghost" size="sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Collapse question' : 'Expand question'}</Button>}
    {/* An incoming message still being worked on: the robot is its add-on, dimmed like the other robots. The chat's own end robot stands back for it. */}
    {liveRow && item.kind === 'update' && <div className="px-2 text-muted-foreground opacity-60 transition-opacity hover:opacity-100 has-[[aria-expanded=true]]:opacity-100 has-[[data-wait=approval]]:opacity-100"><WorkLog threadId={item.threadId} turnId={item.turnId} sourceSeqStart={item.questionSeq} startedAt={item.createdAt} live><RobotLoader className="h-8" label="Working on the message" /></WorkLog></div>}
    {/* Where the agent's reply would be, so on its side. */}{part === 'question' && <Button variant="ghost" size="sm" className="flex h-6 gap-1.5 px-2 text-xs text-muted-foreground" onClick={() => onJump?.(`${last.id}:answer`)}><Icon name="ArrowDown" aria-hidden className="size-3.5" />Answered below</Button>}
    {/* An interim reply and the final answer in one card: the interim goes first, as it came, under the same "Answered below"
        line a split card has (the answer is right under it here, so the line only says so). */}
    {answeredHere && <><span className="flex h-6 w-fit items-center gap-1.5 px-2 text-xs font-medium text-muted-foreground"><Icon name="ArrowDown" aria-hidden className="size-3.5" />Answered below</span>{interimReply}</>}
    {part !== 'question' && item.answer && <>{/* An agent's question carries its asking turn, but the owner's reply has no work behind it. */}{chat && item.turnId && item.kind !== 'for_me' && <div className="px-2"><WorkLog threadId={item.threadId} turnId={item.turnId} sourceSeqStart={item.questionSeq} sourceSeqEnd={item.answerSeq} startedAt={item.createdAt} completedAt={item.answeredAt ?? item.updatedAt} answerSeq={item.answerSeq} answer={item.answer} /></div>}{item.kind !== 'for_me' ? <>{agentBody(fullText ?? item.answer, item.answerSeq)}{fullButton}</>
      /* The owner's reply goes into the chat as their own message (the question quoted), so the conversation shows that one
         bubble; elsewhere it stands under the question on the owner's side, as bb draws the owner's messages. */
      : !chat || compact ? <div className="ml-auto w-fit min-w-0 max-w-[85%] sm:max-w-[70%]"><div className={userBubble}><div className="break-words"><InlineCommentText threadId={item.threadId} text={item.answer} /></div></div></div> : null}</>}
    {!answeredHere && <>{interimReply}</>}
    {part !== 'question' && <>{item.likelyInterim && item.status === 'answered' && <div className="flex flex-wrap items-center gap-2 px-2 text-xs text-muted-foreground"><span>Looks like an interim reply</span><Button size="sm" variant="ghost" onClick={() => void act(() => rpc.call('keepWaiting', { id: last.id }))}>Keep waiting</Button><Button size="sm" variant="ghost" onClick={() => void act(() => rpc.call('setInterim', { id: last.id, value: false }))}>It's the answer</Button></div>}
    {item.interruptedAt != null && <div className="px-2 text-xs text-muted-foreground">Turn interrupted</div>}
    {item.failedAt !== null && <FailedTurnError title={item.failureTitle} reason={item.failureReason} onRetry={item.kind === 'mine' ? () => void act(() => rpc.call('retryTurn', { id: last.id })) : undefined} />}
    {item.snoozedUntil !== null && <div className="flex items-center gap-2 px-2 text-xs text-muted-foreground">Snoozed until {new Date(item.snoozedUntil).toLocaleString()} <Button size="sm" variant="ghost" onClick={() => void act(() => rpc.call('snooze', { id: last.id, until: null }))}>Unsnooze</Button></div>}
    {item.taskKey && <UrlLink href={`/plugins/work-board/work-board/task/${encodeURIComponent(item.taskKey)}`} className="mx-2 text-xs">{item.taskKey}</UrlLink>}
    </>}{part !== 'answer' && item.note && <p className="px-2 text-sm text-muted-foreground whitespace-pre-wrap"><UserText threadId={item.threadId} text={item.note} /></p>}
    {/* While the answer is owed, the robot walks where it will appear, above the actions (raw statuses told the owner nothing). */}
    {/* While the message is still on its way (see sendingItem in inbox.tsx) the robot's place is kept but left empty. */}{liveRow && item.kind === 'mine' && item.status === 'waiting' && <div className={`${item.id.startsWith('ans_sending') ? 'invisible ' : ''}px-2 text-muted-foreground opacity-60 transition-opacity hover:opacity-100 has-[[aria-expanded=true]]:opacity-100 has-[[data-wait=approval]]:opacity-100`}><WorkLog threadId={item.threadId} turnId={item.turnId} sourceSeqStart={item.questionSeq} startedAt={item.createdAt} live><button {...robotProps} title="Waiting for the answer"><RobotLoader className="h-8" label="Waiting for the answer" /></button></WorkLog></div>}
    {/* An open question's choices come before its action row, which closes the card. */}
    {part !== 'question' && askable && !item.questions && <div className="flex flex-wrap gap-1 px-2">{(item.options ?? suggested?.options ?? []).map(option => <Button key={option} size="sm" variant={option === item.recommended ? 'default' : 'outline'} className="h-auto min-h-8 whitespace-normal py-1 text-left [overflow-wrap:anywhere]" disabled={pending} onClick={() => {
      if (option !== suggested?.failure) { void reply(undefined, option); return; }
      const prefix = `${option}.`;
      setText(current => current.startsWith(prefix) ? current : current ? `${prefix}\n${current}` : prefix);
      setReplyMode('manual');
    }}>{option}{option === item.recommended && <>{' '}<span className="sr-only">(recommended)</span></>}</Button>)}{decline}
      {item.recommendReason && <p className="w-full pt-1 text-xs text-muted-foreground">{item.recommendReason}</p>}</div>}
    {part !== 'question' && askable && item.questions && <div className="px-2"><QuestionForm threadId={item.threadId} requireAny questions={item.questions} hidePrompt={item.questions.length === 1} onSubmit={answers => reply(undefined, answerText(item.questions!, answers))} {...(decline && dismiss ? { onCancel: () => act(async () => { for (const member of group) await rpc.call('setDismissed', { id: member.id, dismissed: true }); }), cancelLabel: dismiss[0] } : {})} />
      {item.recommendReason && <p className="pt-1 text-xs text-muted-foreground">{item.recommendReason}</p>}</div>}
    {part !== 'question' && item.notice && <NoticeActions item={item} />}
    {part !== 'question' && <>{/* One action row for all agent text. An incoming message with no reply of its own has none: its own row has expand and its link. */}{!bare && <div className="flex items-center gap-2">{chat && (item.kind === 'for_me' || (!hasHeader && item.kind === 'update')) && <span className="pl-2">{time}</span>}<div className={`flex items-center gap-0.5 px-1 ${rowFade} has-[[role=menu]]:opacity-100`}>
      {item.kind === 'for_me' && replyButton}
      {item.kind !== 'for_me' && item.answer && wholeReply(fullText || item.answer, last.id, item.answerSeq ?? item.questionSeq)}
      {(text => text && <MessageCopy small text={text} />)(fullText || item.answer || (item.kind === 'for_me' ? item.question : ''))}
      {!placeholder && <MessageCopy small link text={messageLink(item.projectId, item.threadId, seq)} />}
      {/* In the chat the conversation is already open here; other views still link to it. */}{!chat && item.kind !== 'for_me' && !item.threadDeleted && !placeholder && <Button asChild size="sm" {...iconProps('Open in chat')}><UrlLink href={href} onClick={() => { if (unread) void act(() => rpc.call('markRead', { ids: group.filter(isUnread).map(member => member.id) })); }}><Icon name="ExternalLink" aria-hidden /></UrlLink></Button>}
      {/* A notice is settled with Done (NoticeActions), not by reading it. */}{markable && unread && !item.notice && <Button size="sm" {...iconProps('Mark read')} onClick={() => void act(() => rpc.call('markRead', { ids: group.filter(isUnread).map(member => member.id) }))}><Icon name="MailOpen" aria-hidden /></Button>}
      <div className="relative" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node) && !menuBox.current?.contains(event.relatedTarget as Node)) setMenu(null); }} onKeyDown={event => { if (event.key === 'Escape') setMenu(null); }}>
        <Button ref={moreButton} size="sm" {...iconProps('More')} aria-haspopup="menu" aria-expanded={!!menu} onClick={() => setMenu(menu ? null : 'main')}><Icon name="MoreHorizontal" aria-hidden /></Button>
        {menu && menuAt && createPortal(<div ref={menuBox} role="menu" aria-label="Item actions" className="fixed z-[100] max-h-[70vh] w-48 overflow-y-auto rounded-lg border border-border bg-background p-1 shadow-lg" style={menuAt} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node) && event.relatedTarget !== moreButton.current && event.relatedTarget !== robotButton.current) setMenu(null); }} onKeyDown={event => { if (event.key === 'Escape') { setMenu(null); (menu === 'robot' ? robotButton : moreButton).current?.focus(); } }}>
          {menu === 'robot' ? dismiss && <button role="menuitem" className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-state-hover" onClick={() => { setMenu(null); void act(async () => { for (const member of group) await rpc.call('setDismissed', { id: member.id, dismissed: true }); }); }}><Icon name={dismiss[1]} aria-hidden className="size-4 text-muted-foreground" />{dismiss[0]}</button>
          : menu === 'main' ? <>
            {item.kind !== 'saved' && <button role="menuitem" className="w-full rounded px-2 py-1.5 text-left text-sm hover:bg-state-hover" onClick={() => { setMenu(null); void act(() => rpc.call('setPinned', { id: last.id, pinned: !item.pinned })); }}>{item.pinned ? 'Remove from Saved' : 'Save'}</button>}
            {item.kind !== 'saved' && <button role="menuitem" className="w-full rounded px-2 py-1.5 text-left text-sm hover:bg-state-hover" onClick={() => setMenu('snooze')}>Remind later</button>}
            {item.kind !== 'saved' && workBoard?.available && <button type="button" role="menuitem" className="w-full rounded px-2 py-1.5 text-left text-sm hover:bg-state-hover" onClick={() => setMenu('task')}>Create task</button>}
            {item.kind === 'saved' && dismiss && <button role="menuitem" className="w-full rounded px-2 py-1.5 text-left text-sm hover:bg-state-hover" onClick={() => { setMenu(null); void act(async () => { for (const member of group) await rpc.call('setDismissed', { id: member.id, dismissed: true }); }); }}>{dismiss[0]}</button>}
          </> : menu === 'snooze' ? <>{(['In 1 hour', 'This evening', 'Tomorrow 9:00', 'Next Monday 9:00'] as const).map((label, index) => <button key={label} role="menuitem" className="w-full rounded px-2 py-1.5 text-left text-sm hover:bg-state-hover" onClick={() => { const now = new Date(), until = new Date(now); if (index === 0) until.setHours(now.getHours() + 1); if (index === 1) { until.setHours(18, 0, 0, 0); if (+until <= +now) until.setTime(+now + 3 * 3600000); } if (index === 2) { until.setDate(now.getDate() + 1); until.setHours(9, 0, 0, 0); } if (index === 3) { until.setDate(now.getDate() + ((8 - now.getDay()) % 7 || 7)); until.setHours(9, 0, 0, 0); } setMenu(null); void act(() => rpc.call('snooze', { id: last.id, until: +until })); }}>{label}</button>)}</> : [...(workBoard?.projects ?? [])].sort((a, b) => Number(b.id === localStorage.getItem(PROJECT_CHOICE)) - Number(a.id === localStorage.getItem(PROJECT_CHOICE))).map(project => <button key={project.id} role="menuitem" className="w-full rounded px-2 py-1.5 text-left text-sm hover:bg-state-hover" onClick={() => { localStorage.setItem(PROJECT_CHOICE, project.id); setMenu(null); void act(() => rpc.call('createTask', { id: last.id, projectId: project.id })); }}>{project.name}</button>)}
        </div>, document.body)}
      </div>
      {item.kind !== 'for_me' && replyButton}
    </div>{readMark && !(item.kind === 'for_me' && item.status === 'open') && <span className="ml-auto flex items-center px-2 text-muted-foreground">{readMark}</span>}</div>}
    {replying && <ComposerThread.Provider value={item.threadId}><div ref={replyBox}><Composer label="Reply text" sendLabel="Send reply" autoFocus={manualReply} value={text} onChange={setText} attachments={files} onAttachments={update => setFiles(update)} projectId={item.projectId} pending={pending} sendDisabled={!text.trim() && !files.length} onSend={options => void reply(options)} /></div></ComposerThread.Provider>}
    {feedback && <p role="status">{feedback}</p>}</>}{(error || answering?.failed.get(item.id)) && <p role="alert" className="text-sm text-destructive">{error || answering?.failed.get(item.id)}</p>}
  </li>;
}

// The actions a plugin attached to its notice, then Done. The plugin does the work and answers here; a notice is
// open, running (its action is in flight), unknown (the action's outcome is unknown: only Retry or Close anyway) or settled.
function NoticeActions({ item }: { item: Item }) {
  const rpc = useRpc<AgentHubRpcContract>(), notice = item.notice!, { threads } = experimental_useSidebarThreads();
  const [step, setStep] = useState<string | null>(null), [value, setValue] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState(''), [result, setResult] = useState('');
  const label = (id: string) => notice.actions.find(action => action.id === id)?.label ?? id;
  const run = async (write: () => Promise<{ message?: string | null }>) => {
    setBusy(true); setError(''); setResult('');
    try { const answer = await write(); setStep(null); setValue(''); if (answer.message) setResult(answer.message); } catch (cause) { setError(message(cause)); } finally { setBusy(false); }
  };
  const act = (id: string, input?: string) => run(() => rpc.call('noticeAction', { id: item.id, action: id, ...(input === undefined ? {} : { value: input }) }));
  const close = (force?: true) => run(async () => { await rpc.call('noticeDone', { id: item.id, ...(force ? { force } : {}) }); return {}; });
  // The same choice buttons as an open question's, so they wrap to fit a phone.
  const choice = 'h-auto min-h-8 whitespace-normal py-1 text-left [overflow-wrap:anywhere]';
  const feedback = <>{error && <p role="alert" className="text-xs text-destructive">{error}</p>}{result && <p role="status" className="text-xs text-muted-foreground">{result}</p>}</>;
  if (notice.settledAt !== null) return <div className="space-y-1 px-2"><p className="text-xs text-muted-foreground">{notice.settledBy === 'done' ? 'Done' : `${label(notice.settledBy ?? '')} · done`}</p>{feedback}</div>;
  const pending = notice.pending;
  if (pending?.unknown) return <div className="space-y-1.5 px-2">
    <p className="text-xs text-muted-foreground">The outcome of {label(pending.action)} is unknown.</p>
    <div className="flex flex-wrap gap-1"><Button size="sm" variant="outline" className={choice} disabled={busy} onClick={() => void act(pending.action)}>Retry {label(pending.action)}</Button><Button size="sm" variant="ghost" className={`${choice} text-muted-foreground`} disabled={busy} onClick={() => void close(true)}>Close anyway</Button></div>
    <p className="text-xs text-muted-foreground">Closing does not stop {label(pending.action)} in {notice.source}; check it there.</p>
    {feedback}
  </div>;
  const active = notice.actions.find(action => action.id === step), input = active?.input;
  // Any live session of the notice's project, child sessions too: the plugin checks the choice again.
  const sessions = input?.kind === 'thread' ? threads.filter(thread => thread.projectId === item.projectId && thread.archivedAt === null).sort((a, b) => b.updatedAt - a.updatedAt) : [];
  return <div className="space-y-1.5 px-2">
    <div className="flex flex-wrap gap-1">
      {notice.actions.map(action => <Button key={action.id} size="sm" variant={step === action.id ? 'default' : 'outline'} className={choice} disabled={busy || !!pending} aria-expanded={action.input ? step === action.id : undefined} onClick={() => { setError(''); setResult(''); if (action.input) { setStep(step === action.id ? null : action.id); setValue(''); } else void act(action.id); }}>{action.label}</Button>)}
      <Button size="sm" variant="outline" className={choice} disabled={busy || !!pending} onClick={() => void close()}>Done</Button>
    </div>
    {pending && <p className="text-xs text-muted-foreground">{label(pending.action)}…</p>}
    {active && input && <form className="flex flex-wrap items-center gap-1" onSubmit={event => { event.preventDefault(); if (value.trim()) void act(active.id, value.trim()); }}>
      {input.kind === 'thread' ? <Select value={value} onValueChange={setValue}><SelectTrigger aria-label={input.label} className="h-8 min-w-0 flex-1 sm:max-w-80"><SelectValue placeholder={`Choose ${input.label.toLowerCase()}`} /></SelectTrigger><SelectContent>{sessions.map(thread => <SelectItem key={thread.id} value={thread.id}>{thread.displayTitle ?? thread.title ?? 'Untitled thread'}</SelectItem>)}</SelectContent></Select>
        : <Input aria-label={input.label} placeholder={input.label} maxLength={500} value={value} onChange={event => setValue(event.target.value)} className="h-8 min-w-0 flex-1" />}
      <Button type="submit" size="sm" className={choice} disabled={busy || !value.trim()}>{active.label}</Button>
      <Button type="button" size="sm" variant="ghost" className={choice} disabled={busy} onClick={() => { setStep(null); setValue(''); }}>Cancel</Button>
    </form>}
    {feedback}
  </div>;
}

// Like bb's chat: earlier messages load by themselves when the reader nears the top, with a small spinner while they
// come. Without IntersectionObserver (old browsers, tests) a plain Load earlier link stands in.
export function EarlierLoader({ loading, enabled = true, onLoad, label = 'Load earlier' }: { loading: boolean; enabled?: boolean; onLoad: () => void; label?: string }) {
  const sentinel = useRef<HTMLDivElement>(null), load = useRef(onLoad); load.current = onLoad;
  const watch = typeof IntersectionObserver !== 'undefined';
  useEffect(() => {
    const node = sentinel.current; if (!node || !watch || !enabled || loading) return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) load.current(); }, { rootMargin: '600px 0px 0px 0px' });
    observer.observe(node); return () => observer.disconnect();
  }, [watch, enabled, loading]);
  return <div ref={sentinel} className="flex min-h-8 items-center justify-center">{loading ? <Icon name="Spinner" aria-label={label === 'Load earlier' ? 'Loading earlier messages' : 'Loading newer messages'} className="size-4 animate-spin text-muted-foreground" /> : !watch && <Button variant="ghost" size="sm" className="text-xs text-muted-foreground" onClick={onLoad}>{label}</Button>}</div>;
}

function Page({ threadId, view, projectId, query, cursor, orphans }: { threadId?: string; view: View; projectId?: string; query: string; cursor?: string; orphans?: Item[][] }) {
  // A thread tab's older pages freeze once loaded, as HistoryPage does, so they stop refetching on every tick.
  const [settled, setSettled] = useState(false);
  const result = useQuery({ contract: rpcContract, method: 'list', input: { view, ...(threadId ? { threadId, order: 'activity' as const } : {}), ...(projectId ? { projectId } : {}), query, ...(cursor ? { cursor } : {}), limit: 50 }, enabled: !threadId || !cursor || !settled });
  useEffect(() => { if (threadId && cursor && result.data) setSettled(true); }, [threadId, cursor, result.data]);
  const [next, setNext] = useState(false);
  const firstUnread = useRef<string | null | undefined>(undefined);
  // A thread tab reads like the chat beside it: oldest first, earlier pages load above.
  const chronological = !!threadId, nextCursor = result.data?.nextCursor;
  // The thread or one of its sub-sessions still works: updates keep flying in, so the last one stays in its group.
  const { threads: sidebar } = experimental_useSidebarThreads(), thread = sidebar.find(t => t.id === threadId);
  const below = (id: string): typeof sidebar => sidebar.filter(t => t.parentThreadId === id).flatMap(t => [t, ...below(t.id)]);
  const busy = !!thread && experimental_resolveThreadStatus({ thread, hiddenThreads: below(thread.id), hasUnsubmittedDraft: false, rowStatus: null }).isWorking;
  // Open agent questions live in the Questions section; the thread feed shows them once replied.
  // In History, a question whose answer still waits in the queue is not shown until bb delivers it, as in the Inbox chat; Saved and Pinned keep it.
  // A settled older page keeps the link as read, so its awaiting rows take the server's live state instead of staying hidden for good.
  const frozen = !!threadId && !!cursor && settled;
  const resolve = useAwaitingResolver(frozen ? threadId : undefined, result.data?.items ?? []);
  const delivered = result.data?.items.flatMap(item => view !== 'all' ? [item] : frozen ? resolve(item) : awaitsDelivery(item) ? [] : [item]) ?? [];
  const items = result.data ? (chronological ? [...delivered].reverse().filter(item => item.kind !== 'for_me' || item.status !== 'open') : delivered) : [];
  if (chronological && !cursor && result.data && firstUnread.current === undefined) firstUnread.current = items.find(isUnread)?.id ?? null;
  // Pages render apart, so a split question older than this page goes on to the earlier one.
  // As in the Inbox chat: an update shown in full at the end stays so when a turn starts (see conversation's keep).
  const fullTail = useRef<string | null>(null);
  const { entries, orphans: carry } = chronological ? conversation(items.map(item => [item]), !!nextCursor, orphans, !cursor && !busy, fullTail.current) : { entries: items.map((item): Entry => ({ group: [item] })), orphans: [] };
  { const last = entries.at(-1); fullTail.current = !cursor && last && !last.updates && !last.part && last.group.length === 1 && last.group[0]!.kind === 'update' ? last.group[0]!.id : null; }
  const asks = items.filter(item => item.kind === 'for_me').map(item => item.question);
  const jump = (id: string) => document.querySelector(`[data-history-ids~="${id}"]`)?.scrollIntoView?.({ block: 'center' });
  const more = nextCursor && (next ? <Page key={nextCursor} {...{ threadId, view, projectId, query }} cursor={nextCursor} orphans={carry} /> : chronological ? <EarlierLoader loading={false} onLoad={() => setNext(true)} /> : <Button variant="ghost" size="sm" className="mx-auto flex text-xs text-muted-foreground" onClick={() => setNext(true)}>Load more</Button>);
  return <>
    {result.isLoading && <p role="status" className="px-2 text-xs text-muted-foreground">Loading answers…</p>}
    {result.error && <div role="alert">{result.error.message} <Button variant="outline" onClick={() => void result.refetch()}><Icon name="ArrowReloadHorizontal" aria-hidden />Retry</Button></div>}
    {result.data && <>
      {!cursor && !items.length && <EmptyState icon={emptyCopy[view][0]} title={emptyCopy[view][1]}>{query ? 'Nothing matches this search.' : emptyCopy[view][2]}</EmptyState>}
      {chronological && more}
      <AskQuestionsContext.Provider value={asks}><ul aria-label="Answers" className={chronological ? 'divide-y divide-border-seam [&>:has(+[data-new])]:border-b-0 [&>:has(+[data-paired])]:border-b-0' : 'space-y-3'}>{entries.map(({ group, part, updates, late, paired }) => { const item = group[0], card = (member: Item) => <ItemCard item={member} part={part} paired={paired} late={updates ? undefined : late} onJump={jump} chat={chronological} markable autoRead={chronological && view === 'all'} replyToOwn={!threadId} />; return <Fragment key={part === 'answer' ? `${item.id}:answer` : item.id}>{chronological && part !== 'question' && group.some(member => member.id === firstUnread.current) && <li data-new className="flex items-center gap-3 border-b-0 py-2 text-xs font-medium text-muted-foreground"><span className="h-px flex-1 bg-border" />New<span className="h-px flex-1 bg-border" /></li>}{updates ? <UpdateGroup items={group}>{card}</UpdateGroup> : card(item)}</Fragment>; })}</ul></AskQuestionsContext.Provider>
      {!chronological && more}
    </>}
  </>;
}

type ViewOption = { value: View | 'inbox'; label: string; hint: string; icon: IconName };
// The views as tasks: what is new, what I am waiting for, what I owe, what I kept, everything.
// Removal candidate (review 2026-11): unused in day-to-day work so far (the view picker beyond Inbox); keep until a usage review decides.
// The thread tab's views; the page only switches between chats and the Questions section.
const viewOptions: ViewOption[] = [
  { value: 'unread', label: 'Unread', hint: 'New answers in this thread', icon: 'Mail' },
  { value: 'waiting', label: 'Awaiting answer', hint: 'Your questions agents have not answered yet', icon: 'Clock' },
  { value: 'saved', label: 'Saved', hint: 'Messages you saved or pinned', icon: 'Star' },
  { value: 'all', label: 'History', hint: 'Every question and answer, searchable', icon: 'LayoutList' },
];

// One-line previews and short labels stay plain text; a sent message is drawn whole by InlineCommentText. In plain text,
// thread mentions and Markdown links (the composer stores task chips as links) render through bb as a whole.
const THREAD_URL = /\bhttps?:\/\/[^\s/]+(?:\/projects\/[\w-]+)?\/threads\/(thr_[A-Za-z0-9_-]+)(?:\?msg=(\d+))?(?![\w/])/g;
const MENTION = /(@thread:thr_[A-Za-z0-9_-]+(?:#msg=\d+)?|\[[^\]\n]+\]\([^)\s]+\))/;
export function InlineCommentText({ text, threadId }: { text: string; threadId: string }) {
  const parsed = parseInlineComments(text);
  return <div className="space-y-2">{parsed.comments.map((entry, index) => <div key={index}>
    {entry.passage && <div className="border-l-2 border-border-seam pl-2 text-muted-foreground"><div className="line-clamp-3"><SentText text={entry.passage} threadId={threadId} /></div></div>}
    {entry.comment && <SentText text={entry.comment} threadId={threadId} />}
  </div>)}{parsed.text.trim() && <SentText text={parsed.text} threadId={threadId} />}</div>;
}
// A leading command or skill keeps its pill, which bb's renderer cannot draw; text on the command's line follows the pill.
function SentText({ text, threadId }: { text: string; threadId: string }) {
  const commands = useThreadCommands(threadId);
  const match = /^\s*([/$])([^\s]+)/.exec(text), command = match && commands.find(c => c.name === match[2]);
  if (!match || !command) return <AgentMarkdown sent content={text} threadId={threadId} />;
  const rest = text.slice(match[0].length), ownLine = /^[^\S\n]*\n/.test(rest);
  return <div><CommandPill command={command} sigil={match[1] as '/' | '$'} />{' '}<AgentMarkdown sent content={rest} threadId={threadId} className={ownLine ? undefined : 'inline [&>p:first-child]:inline'} /></div>;
}
function CommandPill({ command, sigil }: { command: Parameters<typeof commandMention>[0]; sigil: '/' | '$' }) {
  const mention = commandMention(command, sigil), look = experimental_describePromptMention(mention);
  return <span title={look.title} aria-label={look.text} className={`${look.className} bg-surface-raised/50 font-normal no-underline hover:no-underline cursor-default whitespace-nowrap`}>{command.source === 'skill' ? <Icon name="Zap" aria-hidden className="size-3.5 shrink-0 self-center text-muted-foreground" /> : <PromptMentionIcon mention={mention} className="size-3.5 shrink-0 self-center text-muted-foreground" />}<span className="truncate">{mention.label}</span></span>;
}
// One line for a question's echo: the owner's own words (before any quote they replied to, or their inline comment), without
// block and emphasis marks; mentions, links and task keys stay for UserText to draw as in the full bubble.
export function echoLine(text: string) {
  const parsed = parseInlineComments(text), own = parsed.text || parsed.comments.map(c => c.comment).find(Boolean) || parsed.comments[0]?.passage || '';
  const lines = own.split('\n').filter(line => line.trim() && !/^\s*(?:`{3,}|~{3,})/.test(line)), line = lines.find(l => !/^\s*>/.test(l)) ?? lines[0]?.replace(/^\s*(?:>\s?)+/, '') ?? '';
  return line.replace(/^\s*(?:#{1,6}|[-*+]|\d+[.)])\s+/, '').replace(/(\*\*|__|~~|`)(.+?)\1/g, '$2').replace(/(^|[^*\w])[*_]([^*_\n]+)[*_](?=[^*\w]|$)/g, '$1$2').trim();
}
// Pool replies and quote replies are Markdown with '> ' quote lines; a queued row shows those apart from the reply.
export function quoteSegments(text: string) {
  const parts: { quote: boolean; text: string }[] = [];
  for (const line of text.split('\n')) {
    const quote = /^>\s?/.test(line), body = quote ? line.replace(/^>\s?/, '') : line, last = parts.at(-1);
    if (last && last.quote === quote) last.text += `\n${body}`; else parts.push({ quote, text: body });
  }
  return parts.map(part => ({ ...part, text: part.text.trim() })).filter(part => part.text);
}

export function UserText({ text, prefixes, threadId }: { text: string; prefixes?: string[]; threadId?: string }) {
  // Only prefixes of real Work Board projects, so look-alikes such as GPT-6 or UTF-8 stay text.
  const contextThread = useContext(ComposerThread), commands = useThreadCommands(threadId ?? contextThread);
  const workBoard = useWorkBoard();
  const task = taskKeyRegex(prefixes ?? workBoard?.projects.map(p => p.prefix) ?? []);
  const plain = (text: string, start: boolean) => text.split(/((?:^|\s)[/$][^\s]+)/).map((part, i) => {
    const match = /^(\s*)([/$])([^\s]+)$/.exec(part), command = match && commands.find(c => c.name === match[3]);
    if (!match || !command || (!start && !match[1])) return part;
    return <Fragment key={i}>{match[1]}<CommandPill command={command} sigil={match[2] as '/' | '$'} /></Fragment>;
  });
  const inline = (content: string, key: string) => <Markdown key={key} content={content} className="inline-block align-baseline [&_p]:m-0" />;
  // A pasted bb thread link reads as that thread's mention pill, as bb's composer turns it into one.
  // HTML comments are hidden markers other plugins embed (e.g. a Work Board task id); Markdown never shows them either.
  return <>{text.replace(/<!--[\s\S]*?-->\s*/g, '').replace(THREAD_URL, (_, id: string, seq?: string) => `@thread:${id}${seq ? `#msg=${seq}` : ''}`).split(MENTION).flatMap((part, index) => index % 2 ? [inline(part, `m${index}`)]
    : task ? part.split(task).flatMap((piece, j) => j % 2 ? inline(`[${piece}](/plugins/work-board/work-board/task/${piece})`, `t${index}-${j}`) : plain(piece, index === 0 && j === 0)) : plain(part, index === 0))}</>;
}

function ViewPicker({ options, value, onChange }: { options: ViewOption[]; value: View | 'inbox'; onChange: (value: View | 'inbox') => void }) {
  const [open, setOpen] = useState(false), current = options.find(o => o.value === value) ?? options[0]!;
  return <div className="relative" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setOpen(false); }} onKeyDown={event => { if (event.key === 'Escape') setOpen(false); }}>
    <Button type="button" size="sm" variant="ghost" className="h-8 gap-1.5 px-2 text-sm font-medium" aria-label={`View: ${current.label}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}><Icon name={current.icon} aria-hidden className="size-4 text-muted-foreground" />{current.label}<Icon name="ChevronDown" aria-hidden className="size-3.5 text-muted-foreground" /></Button>
    {open && <div role="menu" aria-label="Views" className="absolute left-0 top-full z-30 mt-1 w-72 rounded-lg border border-border bg-background p-1 shadow-lg">
      {options.map(option => <button key={option.value} type="button" role="menuitemradio" aria-checked={option.value === current.value} className={`flex w-full items-start gap-2.5 rounded-md px-2 py-1.5 text-left hover:bg-state-hover ${option.value === current.value ? 'bg-state-active' : ''}`} onClick={() => { onChange(option.value); setOpen(false); }}>
        <Icon name={option.icon} aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0"><span className="block text-sm">{option.label}</span><span className="block text-xs text-muted-foreground">{option.hint}</span></span>
      </button>)}
    </div>}
  </div>;
}

export function AgentHubPanel({ threadId }: { threadId?: string }) {
  return threadId ? <AgentHubPanelContent threadId={threadId} /> : <ContactPageProvider><AgentHubPanelContent /></ContactPageProvider>;
}
function AgentHubPanelContent({ threadId }: { threadId?: string }) {
  const page = useContactPage(), { select: selectContact, activate } = useContactSelection();
  const rpc = useRpc<AgentHubRpcContract>();
  const { projects, threads } = experimental_useSidebarThreads();
  const [stored, setView] = useStoredState<View | 'inbox'>(threadId ? null : 'bb-plugin-answers:page:view', threadId ? 'unread' : 'inbox');
  // Page sections: Chats, Questions, Saved (messages kept with Save; the thread tab reaches them through its view picker).
  const [savedTab, setSavedTab] = useStoredState(threadId ? null : 'bb-plugin-answers:page:saved-tab', false);
  const view = !threadId ? (savedTab ? 'saved' : 'inbox') : stored === 'pinned' ? 'saved' : stored === 'for_me' ? 'unread' : stored; // Pinned merged into Saved
  const [query, setQuery] = useStoredState(threadId ? null : 'bb-plugin-answers:page:query', '');
  const [searchQuery, setSearchQuery] = useState(query);
  useEffect(() => { const timer = setTimeout(() => setSearchQuery(query), 200); return () => clearTimeout(timer); }, [query]);
  const preferences = usePreferences().data, bbChat = preferences?.chatMode === 'bb';
  const [projectId, setProjectId] = useStoredState(threadId ? null : 'bb-plugin-answers:page:project', '');
  // Page only: the Questions section replaces the chats; a stored 'Asked of you' view (now removed) opens it.
  const [questionsTab, setQuestionsTab] = useStoredState(threadId ? null : 'bb-plugin-answers:page:questions', stored === 'for_me');
  const questions = questionsTab && !savedTab, setQuestions = (on: boolean) => { setQuestionsTab(on); setSavedTab(false); };
  const section = savedTab ? 'saved' : questions ? 'questions' : 'chats', setSection = (next: typeof section) => { setQuestionsTab(next === 'questions'); setSavedTab(next === 'saved'); };
  const openChat = (id: string) => { selectContact(id); setQuestions(false); };
  // On the page a thread link or chip opens the conversation here, not bb's chat (data-bb-chat links need bb's own forms); preventDefault alone stops bb's link, so its own onClick still runs.
  const routeThreadLink = (event: ReactMouseEvent) => {
    const anchor = (event.target as Element).closest?.('a[href]');
    if (!anchor || anchor.hasAttribute('data-bb-chat') || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = threadLink(anchor.getAttribute('href') ?? '');
    if (!link) return;
    event.preventDefault();
    if (link.seq !== null) requestJump(link.threadId, link.seq);
    openChat(link.threadId);
  };
  useEffect(() => {
    if (threadId) return;
    if (page?.open) setQuestions(false);
    const open = (event: Event) => { if (page ? (event as CustomEvent).detail === page : true) setQuestions(false); };
    window.addEventListener(CONTACT_SELECTED, open); return () => window.removeEventListener(CONTACT_SELECTED, open);
  }, [threadId, page]);
  const { rows: pendingRows, settle: settlePending } = usePendingInteractionRows(threadId ? [] : threads);
  // The Questions section is page-only, so a thread tab never reads the global list; it lists only what the owner can still answer, as its badge counts.
  const forMe = useQuery({ contract: rpcContract, method: 'list', input: { view: 'for_me', limit: 50, answerable: true }, enabled: !threadId });
  // Reports other plugins could not deliver: one with a chat waits there, since a report is no question; only one without a chat has nowhere else to show.
  // It stays until the owner settles it (Done or one of its actions): reading it, or Mark all read, does not settle the cause.
  const noticeList = useQuery({ contract: rpcContract, method: 'list', input: { view: 'all', notices: true, unsettled: true, threadId: NOTICE_THREAD, limit: 50 }, enabled: !threadId });
  const notices = noticeList.data?.items.filter(item => item.notice) ?? [];
  const questionCount = Object.values(pendingRows).reduce((sum, rows) => sum + rows.length, 0) + (forMe.data?.items.length ?? 0) + notices.length;
  const [error, setError] = useState('');
  const undo = useReadUndo(), [saved, setSaved] = useTransientText();
  useEffect(() => { const receive = (event: Event) => { const detail = (event as CustomEvent<{created:boolean}>).detail; localStorage.removeItem(SAVED_FLASH); setSaved(detail.created ? 'Saved to Agent Hub' : 'Already in Saved'); }; const stored = localStorage.getItem(SAVED_FLASH); if (stored) { localStorage.removeItem(SAVED_FLASH); try { const detail = JSON.parse(stored); if (Date.now() - detail.at < 5000) receive(new CustomEvent('answers:saved', { detail })); } catch {} } window.addEventListener('answers:saved', receive); return () => window.removeEventListener('answers:saved', receive); }, [setSaved]);
  const list = view === 'saved' || view === 'all';
  // Search and the project filter only help once there is more than one saved message to look through.
  const savedPeek = useQuery({ contract: rpcContract, method: 'list', input: { view: 'saved', limit: 2 }, enabled: view === 'saved' });
  const [contactsHidden, setContactsHidden] = useStoredState('bb-plugin-answers:page:contacts-hidden', false);
  // With our list in bb's sidebar the page column only repeats it, so it and its toggle go.
  const inSidebar = useSidebarContacts();
  const [chatSearch, setChatSearch] = useState(false), [chatOpen, setChatOpen] = useState(false);
  const [chatTitleTarget, setChatTitleTarget] = useState<HTMLDivElement | null>(null), [chatSearchTarget, setChatSearchTarget] = useState<HTMLDivElement | null>(null), [chatActionsTarget, setChatActionsTarget] = useState<HTMLDivElement | null>(null);
  const searchable = list && (view !== 'saved' || !!query || (savedPeek.data?.items.length ?? 0) > 1);
  // iOS zooms into a focused field under 16px; bb's phone text-sm is 15px, so every field here reads 16px on touch screens.
  return <section onPointerDownCapture={activate} onFocusCapture={activate} onClickCapture={threadId ? undefined : routeThreadLink} className="flex h-full flex-col bg-background [@media(pointer:coarse)]:[&_:is(input,textarea,select,[contenteditable=true])]:text-[16px]">
    {threadId && <Pools threadId={threadId} />}
    {/* Left edge on the chat text column (the history list pl-4 plus its rows px-2), so the title lines up with the messages. */}<div className="space-y-2 border-b border-border-seam bg-background py-2 pl-6 pr-4">
      <div data-page-toolbar className="flex min-h-8 items-center gap-1">
        {/* Never narrower than the avatar, so a crowded row truncates the title instead of overlapping the selector. */}<div ref={setChatTitleTarget} className="mr-1.5 hidden min-w-8 max-w-[40%] items-center gap-2.5 overflow-hidden min-[640px]:[&:not(:empty)]:flex" />
        {threadId ? <ViewPicker options={viewOptions} value={view} onChange={setView} />
          // Markup of bb's Preview/Source switch.
          : <div role="tablist" aria-label="Section" className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-border p-0.5">{([['Chats', 'chats'], ['Questions', 'questions'], ['Saved', 'saved']] as const).map(([label, key]) => <Button key={label} type="button" size="sm" variant="ghost" className="h-6 gap-1.5 rounded-sm px-2 text-xs text-muted-foreground max-md:pointer-coarse:h-9" aria-pressed={section === key} onClick={() => setSection(key)}>{label}{key === 'questions' && questionCount > 0 && <span aria-label={`${questionCount} pending`} className="rounded-full bg-surface-recessed px-1.5 text-2xs">{questionCount}</span>}</Button>)}</div>}
        <span className="flex-1" />
        {!threadId && !questions && view === 'inbox' && !inSidebar && <Button size="sm" variant="ghost" className="h-7 px-2 text-muted-foreground max-[639px]:hidden" aria-label={contactsHidden ? 'Show contacts' : 'Hide contacts'} aria-pressed={!contactsHidden} onClick={() => setContactsHidden(!contactsHidden)}><Icon name="PanelLeft" aria-hidden /></Button>}
        <div ref={setChatSearchTarget} className="hidden min-w-0 items-center min-[640px]:flex" />
        {preferences?.showMarkAllRead && !questions && (view === 'inbox' || view === 'unread') && <Button size="sm" variant="ghost" className="h-7 gap-1.5 px-2 text-xs text-muted-foreground" aria-label="Mark all read" {...{ title: "Mark all read" }} onClick={async () => { setError(''); try { const result = await rpc.call('markRead', { all: true, ...(threadId ? { threadId } : {}) }); if ('batch' in result) undo.record(result); } catch (cause) { setError(message(cause)); } }}><Icon name="MailOpen" aria-hidden className="size-3.5" /><span className={chatOpen && !bbChat ? 'min-[640px]:sr-only' : undefined}>Mark all read</span></Button>}
        <div ref={setChatActionsTarget} className="hidden items-center min-[640px]:flex" />
      </div>
      {searchable && !questions && <div className="flex gap-2">
        <input aria-label="Search answers" type="search" placeholder={view === 'saved' ? 'Search saved' : 'Search history'} maxLength={4000} className="min-w-0 flex-1 rounded-md border border-border-seam bg-transparent px-2.5 py-1 text-sm outline-none focus:border-ring" value={query} onChange={event => setQuery(event.target.value)} />
        {!threadId && <select aria-label="Project" className="max-w-40 rounded-md border border-border-seam bg-background px-2 py-1 text-sm" value={projectId} onChange={event => setProjectId(event.target.value)}><option value="">All projects</option>{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select>}
      </div>}
    </div>
    {error && <p role="alert" className="px-4 pt-2 text-sm text-destructive">{error}</p>}{saved && <p role="status" className="px-4 py-2 text-xs">{saved}{view !== 'saved' && <> · <Button size="sm" variant="ghost" onClick={() => threadId ? setView('saved') : setSection('saved')}>Show in Saved</Button></>}</p>}
    {questions ? <QuestionsSection threads={threads} projects={projects} rows={pendingRows} settle={settlePending} items={[...(forMe.data?.items ?? []), ...notices]} loading={!forMe.data || !noticeList.data} onOpen={openChat} /> : view === 'inbox' ? <div className="min-h-0 flex-1"><Inbox contactsHidden={contactsHidden || inSidebar} onBulkRead={undo.record} bbChat={bbChat} search={chatSearch} onSearch={setChatSearch} onChat={setChatOpen} toolbarTargets={{ title: chatTitleTarget, search: chatSearchTarget, actions: chatActionsTarget }} /></div> : <div className={`min-h-0 flex-1 overflow-auto bg-background ${threadId ? 'px-4' : 'p-4'}`}><Page key={JSON.stringify([threadId, view, searchQuery, projectId])} {...{ threadId, view }} query={list ? searchQuery : ''} projectId={list ? projectId || undefined : undefined} /></div>}
    {undo.line}
  </section>;
}


type Sidebar = ReturnType<typeof experimental_useSidebarThreads>;
// Every pending question in one stack, oldest first: bb's blocking forms (one card per thread) and open agent questions.
function QuestionsSection({ threads, projects, rows, settle, items, loading, onOpen }: { threads: Sidebar['threads']; projects: Sidebar['projects']; rows: ReturnType<typeof usePendingInteractionRows>['rows']; settle: (threadId: string, rowId: string) => void; items: Item[]; loading: boolean; onOpen: (threadId: string) => void }) {
  const providers = experimental_useProviders().providers;
  const entries = [...threads.flatMap(thread => rows[thread.id]?.length ? [{ key: thread.id, threadId: thread.id, at: Math.min(...rows[thread.id]!.map(row => row.createdAt)), item: null as Item | null }] : []), ...items.map(item => ({ key: item.id, threadId: item.threadId, at: item.createdAt, item }))].sort((a, b) => Number(b.item?.urgency === 'blocking') - Number(a.item?.urgency === 'blocking') || a.at - b.at);
  if (!entries.length) return loading ? null : <div className="min-h-0 flex-1 overflow-auto"><EmptyState icon={emptyCopy.for_me[0]} title={emptyCopy.for_me[1]}>{emptyCopy.for_me[2]}</EmptyState></div>;
  return <div className="min-h-0 min-w-0 flex-1 overflow-auto p-3"><div className="space-y-3">{entries.map(entry => {
    const thread = threads.find(t => t.id === entry.threadId), projectId = thread?.projectId ?? entry.item?.projectId, notice = entry.item?.notice ?? null, placeholder = entry.threadId === NOTICE_THREAD, title = notice ? entry.item!.question : thread?.displayTitle ?? thread?.title ?? entry.item?.threadTitle ?? 'Untitled thread';
    return <section key={entry.key} aria-label={title} className="min-w-0 overflow-hidden rounded-xl border border-border bg-surface-raised-solid shadow-lift">
      <header className="flex min-w-0 items-center gap-2.5 border-b border-border-hairline px-3 py-2"><Avatar id={entry.threadId} title={title} provider={thread?.providerId ? providers.find(p => p.id === thread.providerId) ?? { id: thread.providerId } : undefined} /><div className="min-w-0 flex-1"><div className="truncate text-sm font-medium">{title}</div><div className="truncate text-xs text-muted-foreground">{projects.find(project => project.id === projectId)?.name ?? entry.item?.projectName ?? 'No project'}{notice && ` · Report from ${notice.source}`} · <time dateTime={new Date(entry.at).toISOString()}>{ago(entry.at)}</time></div></div>{!placeholder && <UrlLink href={answersThreadHref(entry.threadId)} className="shrink-0 text-xs" onClick={event => { event.preventDefault(); onOpen(entry.threadId); }}>Open thread</UrlLink>}{placeholder && notice?.managerThreadId && <UrlLink href={`${projectId ? `/projects/${encodeURIComponent(projectId)}` : ''}/threads/${encodeURIComponent(notice.managerThreadId)}`} className="shrink-0 text-xs">Intended manager</UrlLink>}</header>
      {entry.item ? <ul className="px-2">{/* The header's Open thread already leads to the chat; a card link would only add a row over a form's choices. */}<ItemCard item={entry.item} chat compact /></ul> : <PendingInteractions threadId={entry.threadId} projectId={projectId} pending status={thread?.status} stacked shared={rows[entry.threadId]} onAnswered={rowId => settle(entry.threadId, rowId)} />}
    </section>;
  })}</div></div>;
}

// A thread's open agent questions, oldest first, in bb's collapsible card for the stack above a composer (bb's thread chat
// and the Inbox conversation). Same items as the Questions section, so an answer anywhere closes them everywhere.
// shell: the Inbox stack's card chrome; bb's composer banner draws the card bare.
// An agent question the owner can still answer: not answered, declined (Won't reply) or withdrawn.
export const answerable = (item: Item) => item.kind === 'for_me' && item.status === 'open' && item.dismissedAt === null && item.declinedAt === null;
export const answersThreadHref = (threadId: string) => `/plugins/agent-hub/agent-hub?thread=${encodeURIComponent(threadId)}`;
export function ThreadQuestions({ threadId, shell }: { threadId: string; shell?: string }) {
  const sharedStack = useQuestionStack(), [collapsed, setCollapsed] = useState(false);
  const stack = sharedStack ?? { collapsed, toggle: () => setCollapsed(!collapsed) };
  const { data } = useQuery({ contract: rpcContract, method: 'list', input: { view: 'for_me', threadId, limit: 50, answerable: true } });
  const answering = useContext(AnsweringContext);
  const items = (data?.items ?? []).filter(item => answerable(item) && answering?.answered.get(item.id) !== item.updatedAt).sort((a, b) => Number(b.urgency === 'blocking') - Number(a.urgency === 'blocking') || a.createdAt - b.createdAt);
  if (!items.length) return null;
  const waiting = items.length;
  const card = <section aria-label="Questions for you"><button type="button" aria-expanded={!stack?.collapsed} onClick={stack?.toggle} className="answers-hit flex min-h-9 w-full text-left items-center gap-2 px-3 py-1.5 text-xs text-muted-foreground"><Icon name="MessageQuestion" aria-hidden className="size-3.5 shrink-0" /><span className="min-w-0 flex-1 truncate font-medium text-foreground">{waiting === 1 ? 'Question for you' : 'Questions for you'}</span><span className="rounded-full bg-surface-recessed px-1.5 text-2xs">{waiting}</span><Icon name={stack?.collapsed ? 'ChevronRight' : 'ChevronDown'} aria-hidden className="size-3.5" /></button><ul hidden={stack?.collapsed} aria-label="Questions for you" className="max-h-[min(32rem,50dvh)] divide-y divide-border-seam overflow-y-auto overscroll-contain border-t border-border-hairline px-2">{items.map(item => <ItemCard key={item.id} item={item} chat compact open={shell ? undefined : { href: answersThreadHref(threadId), label: 'Open in Agent Hub' }} />)}</ul></section>;
  return shell ? <div data-promptbox-shell className={shell}>{card}</div> : card;
}
// bb shows its own blocking question forms in its chat; this banner adds only the agents' open questions.
export function ComposerQuestions() {
  const { scope } = useComposer();
  return scope.kind === 'thread' ? <ThreadQuestions threadId={scope.threadId} /> : null;
}

const PANEL_KEY = 'bb-plugin-answers:page-panel-tab';

// bb does not restore the plugin page's side panel, so remember the selected tab and reopen it.
export function useRememberedPagePanel() {
  const panel = experimental_useAppPanel();
  const { open, selectedKey, tabs } = experimental_usePanelTabs();
  const restored = useRef(false);
  useEffect(() => {
    // A phone (even in landscape) has no room for the panel: bb may restore it there, so the page closes it on arrival,
    // and the phone's panel state never overwrites the one remembered for wide screens.
    const wide = window.matchMedia?.('(min-width: 1024px)').matches ?? true;
    if (!restored.current) {
      restored.current = true;
      if (!wide) { if (open) panel.close(); return; }
      const saved = localStorage.getItem(PANEL_KEY);
      if (saved && !open && tabs.some(tab => tab.key === saved)) panel.selectTab(saved);
      return;
    }
    if (!wide) return;
    if (open && selectedKey) localStorage.setItem(PANEL_KEY, selectedKey); else localStorage.removeItem(PANEL_KEY);
  }, [open, selectedKey, tabs, panel]);
}

// bb's own crash screen shows no error, so the app catches its crashes: the message stays on screen with Try again, and
// the stack goes to the plugin log.
export class CrashGuard extends Component<{ where: string; children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error, info: ErrorInfo) {
    const body = { where: this.props.where, message: String(error?.message ?? error).slice(0, 2000), stack: `${error?.stack ?? ''}\n${info.componentStack ?? ''}`.slice(0, 8000) };
    void fetch('/api/v1/plugins/agent-hub/rpc/logClientError', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => {});
  }
  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return <div role="alert" className="m-3 space-y-2 rounded-lg border border-border bg-background p-3 text-sm">
      <p className="font-medium text-destructive">Agent Hub crashed: {error.message}</p>
      <details className="text-xs text-muted-foreground"><summary className="cursor-pointer">Details</summary><pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap">{error.stack}</pre></details>
      <Button size="sm" variant="ghost" onClick={() => this.setState({ error: null })}>Try again</Button>
    </div>;
  }
}
const guarded = <P extends object>(where: string, View: (props: P) => ReactNode) => (props: P) => <CrashGuard where={where}><View {...props} /></CrashGuard>;

// bb runs Work Board's task-link interceptor only on its own thread screen, so on this page a plain click on a task link opens it in the page's Work Board tab.
export function usePageTaskLinks() {
  const panel = experimental_useAppPanel();
  return (event: ReactMouseEvent) => {
    const anchor = (event.target as Element).closest?.('a[href]');
    if (!anchor || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const task = workBoardTask(anchor.getAttribute('href') ?? '');
    // Without room for the panel (a phone), bb's full Work Board view is the better place.
    if (!task || !(window.matchMedia?.('(min-width: 1024px)').matches ?? true)) return;
    if (!panel.openTab({ tab: { id: 'work-board', context: { kind: 'nav-panel', panelId: 'agent-hub' }, availability: 'fixed' } })) return;
    event.preventDefault();
    requestWorkBoardTask(task);
  };
}
function AgentHubPage() {
  useRememberedPagePanel();
  return <div className="contents" onClickCapture={usePageTaskLinks()}><AgentHubPanel /></div>;
}

export default definePluginApp(app => {
  app.slots.experimental_appOverlay({id:'desktop-notifier',component:DesktopNotifier});
  app.slots.settingsSection({id:'settings',title:'Agent Hub',description:'Notifications, conversations and agent warnings.',component:AgentHubSettings});
  registerChatCommands(app);
  app.slots.experimental_threadList({ id: 'agent-hub', title: 'Agent Hub contacts', description: 'Open your Agent Hub conversations from the sidebar.', component: guarded('contacts', AgentHubContacts) });
  app.slots.navPanel({ id: 'agent-hub', title: 'Agent Hub', icon: 'agent-hub/hub', path: 'agent-hub', component: guarded('page', AgentHubPage), experimental_useBadge: useAgentHubBadge });
  app.slots.experimental_tab({ id: 'my-questions', title: 'My questions', icon: 'MessageQuestion', context: { kind: 'thread' }, availability: 'fixed', component: guarded('thread tab', AgentHubPanel) });
  app.slots.experimental_tab({ id: 'info', title: 'Info', icon: 'Info', context: { kind: 'nav-panel', panelId: 'agent-hub' }, availability: 'fixed', component: () => <CrashGuard where="Info tab"><InfoTab /></CrashGuard> });
  app.slots.experimental_tab({ id: 'diff', title: 'Diff', icon: 'FileDiff', context: { kind: 'nav-panel', panelId: 'agent-hub' }, availability: 'fixed', component: () => <CrashGuard where="Diff tab"><DiffTab /></CrashGuard> });
  app.slots.experimental_tab({ id: 'work-board', title: 'Work Board', icon: 'work-board/kanban', context: { kind: 'nav-panel', panelId: 'agent-hub' }, availability: 'fixed', component: () => <CrashGuard where="Work Board tab"><WorkBoardTab /></CrashGuard> });
  app.slots.experimental_tab({ id: 'pools', title: 'Reply pools', icon: 'Sent', context: { kind: 'nav-panel', panelId: 'agent-hub' }, availability: 'fixed', component: () => <CrashGuard where="pools"><Pools /></CrashGuard> });
  app.slots.messageAction({ id: 'pool', title: 'Add to reply pool', icon: 'ListEnd', async run({ threadId, message, selectedText, experimental_panel }) {
    const input = rpcContract.poolAdd.input.parse({ threadId, quote: selectedText ?? message.text, quoteSeq: message.experimental_messageSeq });
    const response = await fetch('/api/v1/plugins/agent-hub/rpc/poolAdd', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
    const body = await response.json();
    if (!response.ok || body?.ok !== true) throw new Error(body?.error?.message ?? 'Unable to add to reply pool');
    rpcContract.poolAdd.output.parse(body.result);
    experimental_panel.openTab({ tab: { id: 'my-questions', context: { kind: 'thread' }, availability: 'fixed' } });
  } });
  app.slots.experimental_appOverlay({ id: 'chat-comment', component: guarded('comment', ChatComment) });
  app.composer.customize({ id: 'questions', scopes: ['thread'], banners: [{ id: 'questions', chrome: 'card', component: guarded('composer banner', ComposerQuestions) }] });
  app.slots.messageAction({ id: 'comment', title: 'Comment', icon: 'MessageSquare', run({ selectedText, message, composer }) {
    if (!composer) throw new Error('The thread composer is unavailable on this surface');
    const selection = window.getSelection();
    const rect = selection?.rangeCount ? selection.getRangeAt(0).getBoundingClientRect() : null;
    window.dispatchEvent(new CustomEvent(COMMENT_EVENT, { detail: { quote: selectedText ?? message.text, quoteSeq: message.experimental_messageSeq, threadId: message.threadId, composer, top: rect?.bottom ?? window.innerHeight / 2, left: rect?.left ?? window.innerWidth / 2 } }));
  } });
  app.slots.messageAction({ id: 'save', title: 'Save to Agent Hub', icon: 'Star', async run({ threadId, message, selectedText, experimental_panel }) {
    const input = rpcContract.save.input.parse({ threadId, seq: message.experimental_messageSeq, role: message.role, text: selectedText ?? message.text });
    // Message actions have no React hook context; use the public plugin RPC endpoint.
    const response = await fetch('/api/v1/plugins/agent-hub/rpc/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
    const body = await response.json();
    if (!response.ok || body?.ok !== true) throw new Error(body?.error?.message ?? `Unable to save to Agent Hub (${response.status})`);
    const result = rpcContract.save.output.parse(body.result);
    const detail = { id: result.id, created: result.created, at: Date.now() };
    localStorage.setItem(SAVED_FLASH, JSON.stringify(detail)); window.dispatchEvent(new CustomEvent('answers:saved', { detail }));
    experimental_panel.openTab({ tab: { id: 'my-questions', context: { kind: 'thread' }, availability: 'fixed' } });
  } });
});

function Deadline({item}:{item:Item}) {
 const [now,setNow]=useState(Date.now());
 useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),60000);return ()=>clearInterval(timer);},[]);
 const minutes=Math.max(0,Math.ceil((item.deadlineAt!-now)/60000)), due=minutes<60 ? `${minutes}m` : minutes<1440 ? `${Math.ceil(minutes/60)}h` : `${Math.ceil(minutes/1440)}d`, answer=defaultAnswer(item).replace(/\*\*/g,'').replace(/\n/g,'; ');
 return <span className="truncate text-muted-foreground" title={answer}>Due in {due} · default: {answer.length>60 ? answer.slice(0,60)+'…' : answer}</span>;
}
