import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { visibleQueueText, type QueueRow } from './queue-message';
import { DRAFT_WAIT } from './recovery';
import { buildReplyMessage } from './reply-message';

// The reply of agent_hub_list: what this thread still owes and awaits, within LIMIT characters. Every section gets rows
// before any excerpt grows, and a section that does not fit says how to read on.
export const LATE_ANSWER_MS = 60_000;
export const LIST_CURSOR = /^(messages|questions|answers):ans_[A-Za-z0-9_-]+$/;
const LIMIT = 2000, ROWS = 20, EXCERPTS = [160, 80, 40] as const, REPLY_LIMIT = 600;

const SECTIONS = {
  messages: {kind:'mine', at:'created_at', where:"status IN ('waiting','deferred')"},
  questions: {kind:'for_me', at:'created_at', where:"status='open'"},
  answers: {kind:'for_me', at:'coalesce(answered_at,0)', where:"status='replied' AND answer_source='user' AND owner_answer_queue_id IS NOT NULL"},
} as const;
type Section = keyof typeof SECTIONS;
type ListRow = {id:string; status:string; question:string; note:string|null; createdAt:number; answeredAt:number|null; queueId:string|null; linked:number};
export type ListPage = {after:boolean; sections:{name:Section; rows:ListRow[]; total:number}[]};

export function readList(db: ReturnType<BbPluginApi['storage']['database']>, threadId: string, after?: string): ListPage {
  const [from, id] = after?.split(':') ?? [];
  const sections = (from ? [from as Section] : Object.keys(SECTIONS) as Section[]).map(name => {
    const {kind, at, where} = SECTIONS[name];
    const last = id ? db.prepare(`SELECT ${at} AS at FROM items WHERE id=? AND thread_id=? AND kind=?`).get(id,threadId,kind) as {at:number} | undefined : undefined;
    if (id && !last) throw new Error('after does not name a row of this thread; call agent_hub_list without arguments');
    const filter = `thread_id=? AND kind='${kind}' AND ${where} AND dismissed_at IS NULL${last ? ` AND (${at},id)<(?,?)` : ''}`;
    const args = last ? [threadId,last.at,id] : [threadId];
    const rows = db.prepare(`SELECT id,status,question,note,created_at AS createdAt,answered_at AS answeredAt,owner_answer_queue_id AS queueId,
      (SELECT count(*) FROM items o WHERE o.thread_id=items.thread_id AND o.owner_answer_queue_id=items.owner_answer_queue_id) AS linked
      FROM items WHERE ${filter} ORDER BY ${at} DESC,id DESC LIMIT ${ROWS}`).all(...args) as ListRow[];
    const {total} = db.prepare(`SELECT count(*) AS total FROM items WHERE ${filter}`).get(...args) as {total:number};
    return {name, rows, total};
  });
  return {after:!!after, sections};
}

const excerpt = (text: string, max: number) => {
  const line = text.replace(/\s+/g,' ').trim();
  return line.length <= max ? line : line.slice(0,max - 1).replace(/[\uD800-\uDBFF]$/,'') + '…';
};

type Group = 'pending' | 'gone' | 'unconfirmed';
const HEADERS: Record<Group,string> = {
  pending: 'Owner answered; delivery pending:',
  gone: 'Owner answered; no longer in the queue (delivered or removed):',
  unconfirmed: 'Owner answered; delivery unconfirmed:',
};

// What agent_hub_list may say about one queued owner reply. The text comes from the queue row alone, never from the stored
// answer, and only whole: otherwise the reason is named, and readQueue asks the agent to read that row itself.
function queuedReply(row: ListRow, queue: QueueRow[] | null, threadId: string, now: number): {group:Group; tail:string; readQueue:boolean} {
  const state = (group: Group, tail = '', readQueue = false) => ({group, tail, readQueue});
  if (queue === null) return state('unconfirmed');
  const entry = queue.find(entry => entry.threadId === threadId && entry.id === row.queueId);
  if (!entry) return state('gone');
  const notShown = (why: string, readQueue = true) => state('pending',`\n  reply text not shown: ${why}`,readQueue);
  const draft = entry.waitingOn?.kind === 'plugin' && entry.waitingOn.pluginId === 'agent-hub' && entry.waitingOn.reason === DRAFT_WAIT;
  if (draft || (entry.sendAt ?? 0) > now) return notShown('held as a draft or scheduled',false);
  if (row.answeredAt === null || row.answeredAt > now - LATE_ANSWER_MS) return state('pending');
  if (row.linked > 1) return notShown(`one queued reply answers ${row.linked} questions`);
  if (entry.content.some(part => part.type !== 'text' && part.visibility !== 'agent-only')) return notShown('it has attachments');
  let text = visibleQueueText(entry);
  // The quote of the question repeats what the line above names; an edited quote stays.
  const quoted = buildReplyMessage([{quote:row.question,note:''}]) + '\n\n';
  if (text.startsWith(quoted)) text = text.slice(quoted.length);
  const encoded = JSON.stringify(text);
  return encoded.length > REPLY_LIMIT ? notShown('too long') : state('pending',`\n  reply waiting for delivery: ${encoded}`);
}

export function renderList(page: ListPage, queue: QueueRow[] | null, threadId: string, now: number): string {
  const replies = new Map(page.sections.find(s => s.name === 'answers')?.rows.map(row => [row.id,queuedReply(row,queue,threadId,now)]));
  const shown: Record<Section,number> = {messages:0, questions:0, answers:0};
  const age = (row: ListRow) => `${Math.max(0,Math.floor((now - row.createdAt)/1000))}s`;
  const render = (max: number) => {
    let hint = false;
    const blocks = page.sections.map(({name, rows, total}) => {
      const visible = rows.slice(0,shown[name]), lines: string[] = [];
      if (name === 'messages') lines.push(...visible.map(row => `${row.id} ${row.status} ${age(row)} ${excerpt(row.question,max)}${row.note ? ' — '+excerpt(row.note,max) : ''}`));
      if (name === 'questions' && visible.length) lines.push('Your open questions to the user:',...visible.map(row => `${row.id} open ${age(row)} ${excerpt(row.question,max)}`));
      if (name === 'answers') for (const group of Object.keys(HEADERS) as Group[]) {
        const mine = visible.filter(row => replies.get(row.id)!.group === group);
        if (mine.length) lines.push(HEADERS[group],...mine.map(row => {
          const {tail, readQueue} = replies.get(row.id)!;
          hint ||= readQueue;
          return `${row.id}${group === 'pending' ? ` [queue ID: ${row.queueId}]` : ''} ${excerpt(row.question,max)}${tail}`;
        }));
      }
      if (name === 'messages' && !total && !page.after) lines.push('No pending questions.');
      if (visible.length && total > visible.length) lines.push(`${total - visible.length} more: agent_hub_list {"after":"${name}:${visible.at(-1)!.id}"}`);
      return {name, text:lines.join('\n')};
    }).filter(block => block.text);
    if (!blocks.length) return 'No more rows; call agent_hub_list without arguments to start over.';
    const body = blocks.map((block,i) => (i ? block.name === 'answers' ? '\n\n' : '\n' : '') + block.text).join('');
    return hint ? `${body}\n\nCheck your queue: \`bb thread queue list ${threadId} --json\`. Read only a reply whose queue ID is listed above. Leave the queue unchanged.` : body;
  };
  // Rows first, one per section in turn, at the shortest excerpt; then the longest excerpt that still fits.
  const full = new Set<Section>();
  for (let count = 1; count <= ROWS; count++) for (const name of ['answers','messages','questions'] as const) {
    if (full.has(name) || count > (page.sections.find(s => s.name === name)?.rows.length ?? 0)) continue;
    shown[name] = count;
    if (render(EXCERPTS.at(-1)!).length > LIMIT) {shown[name] = count - 1; full.add(name);}
  }
  return render(EXCERPTS.find(max => render(max).length <= LIMIT) ?? EXCERPTS.at(-1)!);
}
