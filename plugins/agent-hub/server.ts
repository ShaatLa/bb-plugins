import { createRetention } from './retention';
import { needsMigration, migrateAnswers, migrationStatus } from './migration';
import { createConfig } from './config';
import { mentionsForText, noticeChildren, threadToken } from './mentions';
import { createHash, randomUUID } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { deliveryError } from './delivery';
import { registerRecovery } from './recovery';
import { landsInChat, visibleQueueText } from './queue-message';
import { NOTICE_THREAD, rpcContract, inputs, itemSchema, ITEMS_TAG, COUNTS_TAG, RECIPIENTS_TAG, RECIPIENTS_THROTTLE_MS, POOLS_TAG, QUEUE_TAG, QUEUE_OUTCOME_MS, type QueueOutcome, CONTEXT_TAG, inlinePreviewSchema, tokenomosThreads, tokenomosSum, noticeCallbackOutput, noticeActionsSchema, type NoticeAction, type Item, type ListInput, type Counts, type Attachment, type SendOptions, type FormQuestion, YOUR_CALL, defaultAnswer } from './contract';
import { migrations } from './schema';
import { cap, ATTENTION_SQL, ACTIVE_THREAD_SQL, OWNER_ITEM_SQL, OPEN_ITEM_SQL, failRequest, turnRequest, answersStored, openingQuote, chatQuestion } from './ingest';
// The text of the chat-question warning Agent Hub sent until it stopped warning agents ([answers] before the rename).
const LEGACY_CHAT_QUESTION_WARNING = /^\[(?:agent-hub|answers)\] Your last reply asks the owner a question in chat\./;
import { createDriver, notFound } from './driver';
import { registerCli } from './cli';
import { createNotifier } from './notify';
import { buildReplyMessage } from './reply-message';
import { createAutoMerger } from './queue-merge';
export { buildReplyMessage };
import { inlineCommentPreview } from './inline-comments';
import { spawnGateMessageBody } from './spawn-gate-message';

const NOTICE_PREVIEW = 20000;
// A notice action answers the owner within NOTICE_ANSWER_MS and is aborted after NOTICE_ABORT_MS.
export const NOTICE_ANSWER_MS = 20000, NOTICE_ABORT_MS = 120000;
type Pending = {action:string;value?:string;attemptId:string;at:number};
type NoticeRow = {id:string;source:string;manager_thread_id:string|null;bytes:number;chars:number;actions:string|null;pending:string|null;settled_at:number|null;settled_by:string|null};
const OWNER_QUEUE_HINT_DELAY_MS = 60_000;
export const INSTRUCTIONS = [
  "Call agent_hub_defer for later answers. On arrival, call agent_hub_list, then agent_hub_resolve with the id. You must ask the owner a decision with agent_hub_ask, then end the turn. Keep the question out of chat. With no pending question, you must call agent_hub_report when the owner awaits this turn's result or you hand them work: without it they see no mark. Session messages are not reports.",
  "For messages to other threads, open with one short sentence with the request or result. Use short paragraphs or bullets, one point each. Use inline code for commands, IDs and fields. Put JSON objects in fenced json blocks. Leave blank lines between paragraphs and around code blocks.",
  "A script waking its own thread via `bb thread tell` must start the text with a [tag], e.g. `[example-watcher] done`.",
].join('\n\n');
const optionsSchema=z.array(z.string({error:'options must be a list of strings'}).trim().min(1,'an option is empty; give it text or remove it').max(200,'an option is longer than 200 characters; shorten it'),{error:'options must be a list of 1–6 strings'}).min(1,'options is empty; give 1–6 options or leave options out').max(6,'options has more than 6 entries; keep at most 6').refine(v=>new Set(v).size===v.length,'options must be unique after trimming; remove the duplicate');
// A session started before a tool gained a flag sends it as a string; read 'true'/'false' as the boolean.
const flag=z.preprocess(v=>v==='true' ? true : v==='false' ? false : v,z.boolean({error:'multiSelect must be true or false'}));
const ID_PATTERN=/^ans_[A-Za-z0-9_-]+$/;
const toolId=(fix:string)=>z.string({error:`id is required: ${fix}`}).regex(ID_PATTERN,`id must be an item id such as ans_… exactly as returned by the tools: ${fix}`);
// An unknown field is refused with the accepted ones, since a wrong name is the usual cause.
const strictInput=<T extends z.ZodRawShape>(tool:string,shape:T)=>z.object(shape,{error:iss=>iss.code==='unrecognized_keys' ? `unknown field ${iss.keys.map(k=>`"${k}"`).join(', ')}; ${tool} accepts ${Object.keys(shape).join(', ') || 'no arguments'}` : undefined}).strict();
const DEADLINE='deadlineMinutes must be an integer from 5 to 10080 (minutes); change it or leave it out';
const OPTIONS_NEED='needs options; add options (1–6) that contain it, or drop it';
// The card renders Markdown, so a list only reads as a list when each item starts its own line.
const INLINE_LIST='lists numbered items inside one paragraph; write the question in one short sentence, then put each item on its own line as a Markdown list ("1. …")';
const inlineList=(text?:string)=>!!text && text.split('\n').some(line=>/(?:^|\s)\(?1[.)]\s/.test(line) && /\S\s+\(?2[.)]\s/.test(line));
const toolInputs = {
  list: strictInput('agent_hub_list',{}),
  defer: strictInput('agent_hub_defer',{id:toolId('copy it from agent_hub_list, or leave id out to defer this thread’s newest waiting message').optional(),note:z.string({error:'note must be text'}).max(2000,'note is longer than 2000 characters; shorten it').optional()}),
  resolve: strictInput('agent_hub_resolve',{id:toolId('call agent_hub_list and pass the id of the deferred question whose answer you now have')}),
  report: strictInput('agent_hub_report',{}),
  withdraw: strictInput('agent_hub_withdraw',{id:toolId('copy it from the agent_hub_ask result or from "Your open questions to the user" in agent_hub_list'),reason:z.string({error:'reason is required: say in a few words why the question needs no answer'}).trim().min(1,'reason is empty: say in a few words why the question needs no answer').max(300,'reason is longer than 300 characters; shorten it')}),
  ask: strictInput('agent_hub_ask',{urgency:z.enum(['blocking','normal','low'],{error:'urgency must be blocking, normal or low'}).optional(),deadlineMinutes:z.number({error:DEADLINE}).int(DEADLINE).min(5,DEADLINE).max(10080,DEADLINE).optional(),question:z.string({error:'question must be text'}).trim().min(1,'question is empty; write the question or leave it out and pass questions').max(2000,'question is longer than 2000 characters; shorten it').optional(),options:optionsSchema.optional(),multiSelect:flag.optional(),recommended:z.string({error:'recommended must be text'}).trim().min(1,'recommended is empty; copy one of the options or drop it').optional(),reason:z.string({error:'reason must be text'}).trim().min(1,'reason is empty; explain the recommended option or drop reason').max(300,'reason is longer than 300 characters; shorten it').optional(),
    questions:z.array(strictInput('a part of questions',{question:z.string({error:'each part needs a question: add the question text'}).trim().min(1,'a part has an empty question; write it or remove the part').max(1000,'a part’s question is longer than 1000 characters; shorten it'),header:z.string({error:'header must be text'}).trim().min(1,'header is empty; give a short label or drop it').max(40,'header is longer than 40 characters; shorten it').optional(),options:optionsSchema.optional(),multiSelect:flag.optional(),recommended:z.string({error:'recommended must be text'}).trim().min(1,'recommended is empty; copy one of the options or drop it').optional()})
      .refine(q=>!inlineList(q.question),{message:`this part ${INLINE_LIST}`,path:['question']})
      .refine(q=>!q.multiSelect || !!q.options,{message:'multiSelect needs options to tick; add options to this part or drop multiSelect',path:['multiSelect']})
      .refine(q=>q.recommended===undefined || !!q.options,{message:`recommended ${OPTIONS_NEED}`,path:['recommended']})
      .refine(q=>q.recommended===undefined || !q.options || q.options.includes(q.recommended),{message:'recommended must equal one of this part’s options exactly; fix it or add it to options',path:['recommended']}),{error:'questions must be a list of 2–10 parts, each with its own question'}).min(2,'questions needs 2–10 parts; for one question pass question instead').max(10,'questions has more than 10 parts; split them over two asks or merge some').optional()})
    .refine(p=>p.question!==undefined || !!p.questions,{message:'question is required for a single question: add question, or pass questions (2–10 parts) instead',path:['question']})
    .refine(p=>!inlineList(p.question),{message:`question ${INLINE_LIST}`,path:['question']})
    .refine(p=>!p.questions || (p.options===undefined && p.multiSelect===undefined && p.recommended===undefined && p.reason===undefined),{message:'with questions, put options, multiSelect and recommended on each part and drop the top-level reason (parts take no reason)',path:['questions']})
    .refine(p=>!!p.questions || !p.multiSelect || !!p.options,{message:'multiSelect needs options to tick; add options or drop multiSelect',path:['multiSelect']})
    .refine(p=>!!p.questions || p.recommended===undefined || !!p.options,{message:`recommended ${OPTIONS_NEED}`,path:['recommended']})
    .refine(p=>!!p.questions || p.recommended===undefined || !p.options || p.options.includes(p.recommended),{message:'recommended must equal one of options exactly (after trimming); fix recommended or add it to options',path:['recommended']})
    .refine(p=>p.deadlineMinutes===undefined || !!p.questions || p.recommended!==undefined,{message:'deadlineMinutes on a single question needs recommended (equal to one of options): it is the answer applied at the deadline; add recommended, drop deadlineMinutes, or use questions',path:['deadlineMinutes']})
    .refine(p=>!!p.questions || p.reason===undefined || p.recommended!==undefined,{message:'reason explains the recommended option; add recommended (equal to one of options) or drop reason',path:['reason']}),
};
const formQuestion=(id:string,prompt:string,q:{header?:string;options?:string[];multiSelect?:boolean;recommended?:string;reason?:string}):FormQuestion=>({id,prompt,...(q.header ? {shortLabel:q.header} : {}),
  options:[...(q.options ?? []).filter(o=>o!==YOUR_CALL).map(o=>({value:o,label:o,...(o===q.recommended ? {description:q.reason ? `Recommended: ${q.reason}` : 'Recommended'} : {})})),{value:YOUR_CALL,label:YOUR_CALL,description:'Let the agent decide'}],multiSelect:!!q.multiSelect,allowFreeText:true,required:false});
const NO_TURN='no active turn in this thread; call this from inside the running turn whose final message should carry it';
// Deferred answers expire after three days without answer movement.
export const OWED_EXPIRY_MS = 3 * 24 * 60 * 60 * 1000;
type Row = Record<string, any>;
export default function plugin(bb: BbPluginApi) {
  if (!needsMigration(bb)) return start(bb, null);
  return migrateAnswers(bb).then(() => start(bb, null), error => {
    bb.log.error(`Agent Hub migration failed; will retry next start: ${String(error)}`);
    return start(bb, String(error));
  });
}
function start(bb: BbPluginApi, migrationError: string | null) {
  const db = bb.storage.database();
  bb.storage.migrate(db,migrations);
  const migrationPending = !!migrationError && !(db.prepare('SELECT 1 FROM items LIMIT 1').get());
  // Keep a failed import empty so the next start can retry without overwriting new work.
  if (migrationPending) db.pragma('query_only = ON');
  // Leading call goes out at once; calls inside the next 150 ms collapse into one trailing invalidate, so bursts cause one client refetch.
  let invTimer: ReturnType<typeof setTimeout> | undefined, invPending = false, invOff = false;
  const invalidate = (): void => {
    if (invOff) return;
    if (invTimer) { invPending = true; return; }
    bb.rpc.experimental_invalidate([ITEMS_TAG,COUNTS_TAG]); invalidateRecipients();
    invTimer = setTimeout(() => { invTimer = undefined; if (invPending) { invPending = false; invalidate(); } },150); invTimer.unref();
  };
  // shortcut: a recipients read slower than the interval is still restarted until the burst ends; raise it if reads grow.
  let recTimer: ReturnType<typeof setTimeout> | undefined, recPending = false;
  const invalidateRecipients = (): void => {
    if (recTimer) { recPending = true; return; }
    bb.rpc.experimental_invalidate([RECIPIENTS_TAG]);
    recTimer = setTimeout(() => { recTimer = undefined; if (recPending) { recPending = false; invalidateRecipients(); } },RECIPIENTS_THROTTLE_MS); recTimer.unref();
  };
  const retention = createRetention(db,invalidate,e=>bb.log.warn(`Agent Hub retention: ${String(e)}`),!migrationPending);
  const invalidatePools = () => bb.rpc.experimental_invalidate([POOLS_TAG]);
  const queueStamps = new Map<string,number>(); // per thread, bumped by bb's queue events below
  const queueOutcomes = new Map<string,QueueOutcome[]>();
  // Terminal queue events seen while a reply to that thread is being sent, one entry per queue row. queueOutcomes is a short,
  // bounded list for the open chat and may drop an entry before a slow send returns; the send still needs to know its row is
  // already gone or delivered, however many unrelated events came in meanwhile. The map lives exactly as long as the send.
  const sendOutcomes = new Map<string,Map<string,QueueOutcome>>();
  // Per thread, bumped when bb reports its context window usage changed, so the open chat rereads its ring then, not on a timer.
  const contextStamps = new Map<string,{stamp:number;compactedAt:number|null}>();
  const notifier=createNotifier(bb,db);
  const config=createConfig(bb,notifier.settings);
  const onAttention = () => {void notifier.run();};
  const driver = createDriver(bb,db,() => {invalidate(); onAttention();},(threadId,compactedAt) => {const last=contextStamps.get(threadId); contextStamps.set(threadId,{stamp:(last?.stamp ?? 0)+1,compactedAt:compactedAt ?? last?.compactedAt ?? null}); bb.rpc.experimental_invalidate([CONTEXT_TAG]);});
  let projectCache: {expires:number; rows:Awaited<ReturnType<typeof bb.sdk.projects.list>>}|undefined;
  type DisplayThread = {id:string; title:string|null; projectId:string};
  const threadCache=new Map<string,{expires:number; thread:DisplayThread|undefined}>();
  let pluginNameCache: {expires:number; names:Map<string,string>}|undefined;
  // A plugin's display name, as its chat card shows it; a host without the plugin list falls back to the bare id.
  async function pluginNames() {
    if (!pluginNameCache || pluginNameCache.expires<=Date.now()) pluginNameCache={names:await Promise.resolve().then(()=>bb.sdk.plugins.list()).then(r=>new Map(r.plugins.map(p=>[p.id,p.name ?? p.id])),()=>new Map<string,string>()),expires:Date.now()+60000};
    return pluginNameCache.names;
  }
  async function displayProjects() {
    if (!projectCache || projectCache.expires<=Date.now()) projectCache={rows:await bb.sdk.projects.list(),expires:Date.now()+60000};
    return projectCache.rows;
  }
  // bb returns at most 200 threads per call, and the pinned contacts have no such cap.
  async function listThreads(ids:string[]) {
    const out:Awaited<ReturnType<typeof bb.sdk.threads.list>>=[];
    for (let i=0;i<ids.length;i+=200) out.push(...await bb.sdk.threads.list({threadIds:ids.slice(i,i+200),includeHidden:true,limit:200}));
    return out;
  }
  async function displayThreads(ids:string[]) {
    const missing=[...new Set(ids)].filter(id=>!threadCache.has(id) || threadCache.get(id)!.expires<=Date.now());
    if (missing.length) {
      const rows=await listThreads(missing), expires=Date.now()+30000;
      for (const id of missing) {const t=rows.find(t=>t.id===id); threadCache.set(id,{expires,thread:t ? {id:t.id,title:t.title,projectId:t.projectId} : undefined});}
    }
    return ids.flatMap(id=>{const t=threadCache.get(id)?.thread; return t ? [t] : [];});
  }
  const sending = new Set<string>();
  bb.experimental_hooks.on('message.dispatch', registerRecovery(bb, migrationPending ? null : db));
  const get = (id: string): Row => {
    const item = db.prepare('SELECT * FROM items WHERE id=?').get(id) as Row | undefined;
    if (!item) throw new Error('item not found');
    return item;
  };
  const commit = (sql: string, ...params: (string | number | null)[]) => {
    db.prepare(sql).run(...params); invalidate(); return {ok:true as const};
  };
  // What history said about a reply. The events before it never change, so it is searched once while the server runs.
  const foundInHistory = new Map<string,boolean>();
  // Whether the chat was opened as a sub-session. bb records every change of parent in the chat itself, and the first one
  // names the parent it was born with; a chat without one still has that parent, or none.
  async function bornUnderParent(threadId: string) {
    let afterSeq: string | undefined;
    for (;;) {
      const events = await bb.sdk.threads.events.list({threadId,types:['system/operation'],order:'asc',limit:'100',...(afterSeq ? {afterSeq} : {})});
      const move = events.map(e=>e.data as {operation?:string;metadata?:{previousParentThreadId?:string|null}}).find(d=>d.operation==='ownership_change');
      if (move) return !!move.metadata?.previousParentThreadId;
      if (events.length<100) return !!db.prepare('SELECT 1 FROM sub_threads WHERE thread_id=?').get(threadId);
      afterSeq=String(events.at(-1)!.seq);
    }
  }
  function expireOwed(threadId: string) {
    const now = Date.now();
    if (db.prepare("UPDATE items SET dismissed_at=?,wait_children=NULL,updated_at=? WHERE thread_id=? AND kind='mine' AND status='deferred' AND dismissed_at IS NULL AND coalesce(moved_at,created_at)<=?").run(now,now,threadId,now-OWED_EXPIRY_MS).changes) invalidate();
  }
  function counts(): Counts {
    return db.prepare(`SELECT
      count(CASE WHEN kind IN ('mine','update') AND status='answered' AND read_at IS NULL AND snoozed_until IS NULL THEN 1 END) AS unread,
      count(CASE WHEN kind='mine' AND status IN ('waiting','deferred') THEN 1 END) AS waiting,
      count(CASE WHEN kind='for_me' AND status='open' AND declined_at IS NULL THEN 1 END) AS forMe,
      count(CASE WHEN ${ATTENTION_SQL} THEN 1 END) AS inbox
      FROM items INDEXED BY items_open WHERE ${OPEN_ITEM_SQL} AND ${ACTIVE_THREAD_SQL} AND ${OWNER_ITEM_SQL}`).get() as Counts;
  }
  // bb has no "thread read" event, so the badge would keep counting answers already read in bb's chat until the Agent Hub
  // page loads contacts. Counting first applies bb's lastReadAt to threads with unread answers (at most every 15 s).
  // Agent questions stay: reading the thread in bb does not answer them.
  let bbReadSyncedAt = 0;
  const NOT_NOTICE_SQL = 'id NOT IN (SELECT id FROM notices)';
  // bb also counts sending a message as reading its thread (lastReadAt = the send time, to the millisecond), even a queued
  // message it sends by itself when a turn ends, while nobody is looking; taking that as a read would hide the answer that
  // just arrived. So a lastReadAt that falls right on one of the owner's sends is not a read; only bb's real reads count.
  const sendReads = new Map<string, number>();
  // What bb's lastReadAt covers. A notice is not in bb's chat, so it says nothing about one.
  const BB_READABLE_SQL = `${OPEN_ITEM_SQL} AND ${ATTENTION_SQL} AND kind<>'for_me' AND ${NOT_NOTICE_SQL}`;
  async function applyBbRead(threadId: string, readAt: number) {
    const sent = await bb.sdk.threads.events.list({threadId,types:['client/turn/requested'],order:'desc',limit:'5'}) as {createdAt:number;data?:{initiator?:string}}[];
    if (sent.some(e => e.data?.initiator === 'user' && readAt >= e.createdAt && readAt - e.createdAt < 1000)) { sendReads.set(threadId, readAt); return 0; }
    return db.prepare(`UPDATE items SET read_at=? WHERE id IN (SELECT id FROM items INDEXED BY items_open WHERE thread_id=? AND ${BB_READABLE_SQL} AND coalesce(answered_at,created_at)<=?)`).run(readAt,threadId,readAt).changes;
  }
  // Applies each thread's lastReadAt and returns how many rows it marked read there. One query picks the threads with
  // something to mark, so the usual pass with nothing to do costs no query per thread.
  async function applyBbReads(reads: Map<string,number>) {
    const marked = new Map<string,number>();
    const unseen = [...reads].filter(([threadId,readAt]) => sendReads.get(threadId) !== readAt);
    if (!unseen.length) return marked;
    const due = db.prepare(`SELECT DISTINCT items.thread_id FROM (SELECT key AS rt,value AS ra FROM json_each(?)) CROSS JOIN items INDEXED BY items_open
      WHERE items.thread_id=rt AND ${BB_READABLE_SQL} AND coalesce(answered_at,created_at)<=ra`).all(JSON.stringify(Object.fromEntries(unseen))) as {thread_id:string}[];
    for (const {thread_id} of due) {
      try { const n = await applyBbRead(thread_id,reads.get(thread_id)!); if (n) marked.set(thread_id,n); }
      catch (e) { bb.log.warn(`Agent Hub read sync: ${String(e)}`); }
    }
    return marked;
  }
  async function syncReadFromBb() {
    if (Date.now() - bbReadSyncedAt < 15000) return; bbReadSyncedAt = Date.now();
    const ids = (db.prepare(`SELECT DISTINCT thread_id FROM items INDEXED BY items_open WHERE ${BB_READABLE_SQL}`).all() as {thread_id:string}[]).map(r=>r.thread_id);
    if (!ids.length) return;
    try {
      const reads = new Map((await listThreads(ids)).flatMap(t => t.lastReadAt ? [[t.id,t.lastReadAt] as const] : []));
      if ((await applyBbReads(reads)).size) invalidate();
    } catch (e) { bb.log.warn(`Agent Hub read sync: ${String(e)}`); }
  }
  async function list(raw: ListInput) {
    const p = inputs.list.parse(raw);
    // The notice placeholder is never a real thread, so it is never ingested.
    if (!migrationPending && p.threadId && p.threadId!==NOTICE_THREAD && !db.prepare('SELECT 1 FROM threads_state WHERE thread_id=? AND (last_seq>0 OR ingested_thread_updated_at IS NOT NULL)').get(p.threadId)) await driver.schedule(p.threadId);
    const views = {
      // Same set as the Inbox: unread answers and open agent questions.
      unread:ATTENTION_SQL,
      waiting:"kind='mine' AND status IN ('waiting','deferred')",
      for_me:"kind='for_me' AND status='open'", pinned:'pinned=1', saved:"((kind='saved' AND dismissed_at IS NULL) OR pinned=1)", all:'1=1',
    };
    const where = [views[p.view]], args: (string | number)[] = [];
    if (!p.threadId) where.push(OWNER_ITEM_SQL);
    if (p.notices) where.push('id IN (SELECT id FROM notices)');
    // Notices still waiting for the owner: Done or an action settles them; Remind later hides them until it fires.
    if (p.unsettled) where.push('id IN (SELECT id FROM notices WHERE settled_at IS NULL)','snoozed_until IS NULL');
    // Only questions the owner can still answer, so Won't reply ones cannot crowd them out of a page.
    if (p.answerable) where.push('declined_at IS NULL');
    if (!['all','pinned','saved'].includes(p.view)) where.push('dismissed_at IS NULL','thread_deleted=0',ACTIVE_THREAD_SQL);
    for (const [key,value] of [['thread_id',p.threadId],['project_id',p.projectId]] as const) {
      if (value !== undefined) {where.push(`${key}=?`); args.push(value);}
    }
    // A search of the history leaves out a question whose answer waits in the queue (the chat does not show it), before the limit cuts the matches.
    if (p.query && p.view==='all') where.push("NOT (kind='for_me' AND status='replied' AND answer_source='user' AND owner_answer_queue_id IS NOT NULL)");
    if (p.query) {where.push("(instr(lower(question),lower(?))>0 OR instr(lower(coalesce(answer,'')),lower(?))>0)"); args.push(p.query,p.query);}
    // activity: conversations place an item at its latest activity, so a late answer pages in with its own time.
    const at = p.order === 'activity' ? 'coalesce(answered_at,created_at)' : 'created_at';
    // The rows on one side of (at,id), as conditions to read in turn. One chat in activity order has an index for this, and
    // takes two ranges: the rows tied at that time, then the rest. One condition over both would walk the tied rows already passed.
    type Range = {sql:string; args:(string | number)[]; tied?:boolean};
    const past = (op: '<' | '>', time: number, id: string, idOp: '<' | '<=' | '>' = op): Range[] => p.threadId && p.order === 'activity'
      ? [{sql:`${at}=? AND id${idOp}?`,args:[time,id],tied:true},{sql:`${at}${op}?`,args:[time]}]
      : [{sql:`(${at}${op}? OR (${at}=? AND id${idOp}?))`,args:[time,time,id]}];
    let ranges: Range[] = [{sql:'1',args:[]}];
    if ((p.anchor !== undefined || p.after) && (!p.threadId || p.view !== 'all' || p.order !== 'activity' || p.cursor || p.query || (p.anchor !== undefined && p.after))) throw new Error('Anchored history requires one thread and activity order');
    if (p.anchor !== undefined) {
      const last = 'max(coalesce(question_seq,-1),coalesce(answer_seq,-1),coalesce(interim_seq,-1),coalesce(candidate_seq,-1))';
      // A message from another thread or plugin is stored under the agent's reply, not its own seq: land on the first item that ends at or after it.
      const target = db.prepare(`SELECT *,${at} AS list_at FROM items WHERE thread_id=? AND ${typeof p.anchor === 'number' ? `(question_seq=? OR answer_seq=? OR interim_seq=? OR candidate_seq=?)` : 'id=?'} LIMIT 1`).get(p.threadId, ...(typeof p.anchor === 'number' ? [p.anchor,p.anchor,p.anchor,p.anchor] : [p.anchor])) as Row | undefined
        ?? (typeof p.anchor === 'number' ? db.prepare(`SELECT *,${at} AS list_at FROM items WHERE thread_id=? AND ${last}>=? ORDER BY ${last} LIMIT 1`).get(p.threadId,p.anchor) as Row | undefined : undefined);
      if (!target) return {items:[],nextCursor:null,newerCursor:null};
      ranges = past('<',target.list_at,target.id,'<=');
    }
    const cursor = p.after ?? p.cursor;
    if (cursor) {const [time,id]=cursor.split('|'); ranges = past(p.after ? '>' : '<',Number(time),id!);}
    const limit = p.limit ?? 50, direction = p.after ? 'ASC' : 'DESC';
    const rows: Row[] = [];
    // Tied rows are ordered by id alone: naming `at` too makes SQLite read and sort all of them.
    for (const range of ranges) if (rows.length<=limit) rows.push(...db.prepare(`SELECT *,${at} AS list_at FROM items WHERE ${[...where,range.sql].join(' AND ')} ORDER BY ${range.tied ? '' : `${at} ${direction},`}id ${direction} LIMIT ?`).all(...args,...range.args,limit+1-rows.length) as Row[]);
    const more = rows.length>limit; rows.splice(limit); if (p.after) rows.reverse();
    const titles = new Map<string,string>();
    const ids = [...new Set(rows.filter(r=>!r.thread_deleted && r.thread_id!==NOTICE_THREAD).map(r=>r.thread_id as string))];
    if (ids.length) for (const t of await displayThreads(ids)) titles.set(t.id,t.title ?? t.id);
    // Update captions name the child or sender thread; one that left the sidebar (archived) is looked up by id.
    // Older child-failure rows have no trigger_source, even though their notice names the child.
    const sourceIds = rows.map(row => row.trigger_kind === 'system'
      ? noticeChildren(row.question).ids[0] ?? row.trigger_source as string | null
      : row.trigger_kind === 'agent' ? row.trigger_source as string | null : null);
    const sources = [...new Set(sourceIds.filter((id): id is string => !!id && !titles.has(id)))];
    if (sources.length) for (const t of await displayThreads(sources)) titles.set(t.id,t.title ?? t.id);
    await Promise.all(sources.filter(id=>!titles.has(id)).map(id=>bb.sdk.threads.get({threadId:id}).then(t=>{titles.set(id,t.title ?? id); threadCache.set(id,{expires:Date.now()+30000,thread:{id:t.id,title:t.title,projectId:t.projectId}});},()=>{})));
    const names = new Map<string,string>();
    if (rows.some(r=>r.project_id)) for (const p of await displayProjects()) names.set(p.id,p.name);
    const notices = new Map((rows.length ? db.prepare(`SELECT id,source,manager_thread_id,bytes,length(body) AS chars,actions,pending,settled_at,settled_by FROM notices WHERE id IN (${rows.map(()=>'?').join(',')})`).all(...rows.map(r=>r.id)) as NoticeRow[] : []).map(n=>[n.id,{source:n.source,managerThreadId:n.manager_thread_id,bytes:n.bytes,truncated:n.chars>NOTICE_PREVIEW,
      actions:(JSON.parse(n.actions ?? '[]') as NoticeAction[]).map(({method:_,...action})=>action),pending:n.pending ? {action:(JSON.parse(n.pending) as Pending).action,at:(JSON.parse(n.pending) as Pending).at,unknown:!noticeRuns.has(n.id)} : null,settledAt:n.settled_at,settledBy:n.settled_by}]));
    const items: Item[] = rows.map((row, index) => {
      const value: Row = {};
      for (const [key,v] of Object.entries(row)) if (key !== 'dedupe_key' && key !== 'list_at' && key !== 'failure_title') value[key.replace(/_([a-z])/g,(_,c:string)=>c.toUpperCase())]=v;
      return itemSchema.parse({...value,notice:notices.get(row.id) ?? null,attachments:JSON.parse(row.attachments),snoozedUntil:row.snoozed_until,declinedAt:row.declined_at,failedAt:row.failed_at,failureReason:row.failure_reason,...(row.failure_title ? {failureTitle:row.failure_title} : {}),interruptedAt:row.interrupted_at,likelyInterim:!!row.likely_interim,asks:!!row.asks,chatAsked:!!row.chat_asked,options:row.options===null ? null : JSON.parse(row.options),questions:row.questions===null ? null : JSON.parse(row.questions),recommended:row.recommended,recommendReason:row.recommend_reason,taskKey:row.task_key,trigger:row.trigger_kind ? {kind:row.trigger_kind,sourceId:row.trigger_source,sourceTitle:sourceIds[index] ? titles.get(sourceIds[index]!) ?? null : null} : null,pinned:!!row.pinned,threadDeleted:!!row.thread_deleted,threadTitle:titles.get(row.thread_id) ?? null,projectName:names.get(row.project_id) ?? null});
    });
    const last = rows.at(-1);
    const first = rows[0], newer = first && (p.anchor !== undefined || p.after) && past('>',first.list_at,first.id).some(range => db.prepare(`SELECT 1 FROM items WHERE thread_id=? AND ${range.sql} LIMIT 1`).get(p.threadId,...range.args));
    return {items,nextCursor:more && last ? `${last.list_at}|${last.id}` : null,...(p.anchor !== undefined || p.after ? {newerCursor:newer ? `${first!.list_at}|${first!.id}` : null} : {})};
  }
  // Reading an archived chat's rows must stick (the chat shows them as unread), though they stay out of the counts.
  const READABLE_SQL = ATTENTION_SQL.replace(' AND thread_id NOT IN (SELECT thread_id FROM archived_threads)','');
  function markRead(raw: {all:true;threadId?:string}): {ok:true;batch:string|null;count:number};
  function markRead(raw: z.infer<typeof inputs.markRead>): {ok:true;batch?:string|null;count?:number};
  function markRead(raw: z.infer<typeof inputs.markRead>) {
    const p=inputs.markRead.parse(raw), now=Date.now();
    if ('ids' in p) return commit(`UPDATE items SET read_at=?,read_batch=NULL WHERE id IN (${p.ids.map(()=>'?').join(',')}) AND ${READABLE_SQL}`,now,...p.ids);
    // Reading does not answer an open agent question; it stays counted until answered.
    const batch=randomUUID(), count=db.prepare(`UPDATE items SET read_at=?,read_batch=? WHERE ${p.threadId ? READABLE_SQL : ATTENTION_SQL} AND NOT (kind='for_me' AND status='open')${p.threadId ? ` AND thread_id=? AND ${NOT_NOTICE_SQL}` : ''}`).run(now,batch,...(p.threadId ? [p.threadId] : [])).changes;
    invalidate(); return {ok:true as const,batch:count ? batch : null,count};
  }
  // Reads made in Agent Hub's UI also clear bb's own unread mark on a thread once nothing there is left unread here,
  // and an undo restores it. The CLI path (`bb agent-hub read`) is not a person reading, so it leaves bb alone.
  async function syncBbRead(threadIds: Iterable<string>, read: boolean) {
    for (const threadId of new Set(threadIds)) {
      if (threadId===NOTICE_THREAD) continue;
      if (read && db.prepare(`SELECT 1 FROM items WHERE thread_id=? AND ${ATTENTION_SQL} LIMIT 1`).get(threadId)) continue;
      try { await (read ? bb.sdk.threads.markRead({threadId}) : bb.sdk.threads.markUnread({threadId})); }
      catch (e) { bb.log.warn(`Agent Hub read sync: ${String(e)}`); }
    }
  }
  const threadsOf = (sql: string, ...params: unknown[]) => (db.prepare(`SELECT DISTINCT thread_id FROM items WHERE ${sql}`).all(...params) as {thread_id:string}[]).map(r=>r.thread_id);
  async function markReadFromUi(raw: z.infer<typeof inputs.markRead>) {
    const p=inputs.markRead.parse(raw), result=markRead(p);
    const threads='ids' in p ? threadsOf(`id IN (${p.ids.map(()=>'?').join(',')})`,...p.ids) : p.threadId ? [p.threadId] : result.batch ? threadsOf('read_batch=?',result.batch) : [];
    await syncBbRead(threads,true); return result;
  }
  const deadlinePending=new Set<string>();
  let remindHours=0, reminderSettingsChanged=false;
  let wakeTimer: ReturnType<typeof setTimeout>|undefined, disposed=false;
  function wakeDue() {
    if (disposed || migrationPending) return;
    if (wakeTimer) clearTimeout(wakeTimer);
    const count=db.transaction(()=>db.prepare('UPDATE items SET snoozed_until=NULL,read_at=NULL,notify_state=1 WHERE snoozed_until<=?').run(Date.now()).changes)();
    if (count) {invalidate(); onAttention();}
    if(remindHours>0) {
      const reminders=db.prepare("UPDATE items SET notify_state=1,reminded_at=?,reminders=reminders+1 WHERE kind='for_me' AND urgency='blocking' AND status='open' AND dismissed_at IS NULL AND thread_deleted=0 AND declined_at IS NULL AND reminders<3 AND coalesce(reminded_at,created_at)+?<=? AND (deadline_at IS NULL OR deadline_at>?)").run(Date.now(),remindHours*3600000,Date.now(),Date.now()).changes;
      if(reminders) {invalidate();onAttention();}
    }
    const due=db.prepare("SELECT * FROM items WHERE kind='for_me' AND status='open' AND dismissed_at IS NULL AND thread_deleted=0 AND deadline_at<=?").all(Date.now()) as Row[];
    for (const row of due) {
      if (deadlinePending.has(row.id) || sending.has(row.thread_id)) continue;
      deadlinePending.add(row.id);
      void guarded(row.thread_id,async()=>{
        const item=get(row.id);
        if (item.status!=='open' || item.dismissed_at!==null || item.deadline_at===null || item.deadline_at>Date.now()) return;
        const note=`No answer by the deadline, so going with the default:\n${defaultAnswer({questions:item.questions ? JSON.parse(item.questions) : null,recommended:item.recommended})}`;
        try {
          await deliver(item.thread_id,buildReplyMessage([{quote:item.question,note}]));
          commit("UPDATE items SET status='replied',answer=?,answer_source='agent',deadline_at=NULL,updated_at=? WHERE id=? AND status='open'",note,Date.now(),item.id);
        } catch(e) {bb.log.warn(`Agent Hub deadline: ${String(e)}`); commit('UPDATE items SET deadline_at=NULL WHERE id=?',item.id);}
      }).finally(()=>{deadlinePending.delete(row.id);wakeDue();});
    }
    const next=db.prepare("SELECT min(at) AS at FROM (SELECT CASE WHEN ?>0 THEN coalesce(reminded_at,created_at)+? END AS at FROM items WHERE kind='for_me' AND urgency='blocking' AND status='open' AND dismissed_at IS NULL AND thread_deleted=0 AND declined_at IS NULL AND reminders<3 UNION ALL SELECT snoozed_until AS at FROM items WHERE snoozed_until IS NOT NULL UNION ALL SELECT deadline_at FROM items WHERE kind='for_me' AND status='open' AND dismissed_at IS NULL AND thread_deleted=0 AND deadline_at IS NOT NULL)").get(remindHours,remindHours*3600000) as {at:number|null};
    if (next.at!==null) {wakeTimer=setTimeout(wakeDue,Math.min(Math.max(1000,next.at-Date.now()),2147483647)); wakeTimer.unref();}
  }
  async function guarded<T>(threadId:string, send:()=>Promise<T>): Promise<T> {
    if (sending.has(threadId)) throw new Error('A reply to this thread is already sending');
    sending.add(threadId);
    sendOutcomes.set(threadId,new Map());
    try {return await send();} finally {
      // Releasing the guard changes queueRowLinks' `replying`, yet a send need not change any item or queue row (a failure, a
      // reply to an agent's own message, a queue event that came before the send returned), so the link query is refreshed here.
      sending.delete(threadId); sendOutcomes.delete(threadId);
      bb.rpc.experimental_invalidate([QUEUE_TAG]);
    }
  }
  type ThreadSend = Parameters<BbPluginApi['sdk']['threads']['send']>[0];
  async function sendToThread(request: Omit<ThreadSend, 'mode' | 'pluginSubmission'>, mode:SendOptions['mode']) {
    try {
      const result = await bb.sdk.threads.send({
        ...request,
        mode: mode === 'steer' ? 'steer-if-active' : 'queue-if-active',
        ...(mode === 'draft' ? {pluginSubmission:{pluginId:bb.pluginId,data:{kind:'draft'}}} : {}),
      });
      if (!result.ok) throw new Error('Not sent: bb refused the message');
      return result;
    } catch (error) {
      throw new Error(deliveryError(error));
    }
  }
  async function deliver(threadId:string,text:string,files:Attachment[]=[],opts:SendOptions={mode:'queue'}) {
    if (opts.sendAt!==undefined && opts.sendAt<=Date.now()) throw new Error('Not sent: that time has passed — pick another');
    if (text.length>32000) throw new Error('Not sent: the message exceeds 32,000 characters — split the pool');
    if (files.length>20) throw new Error('Not sent: at most 20 attachments per message — split the pool');
    const inputs=files.map(f=>f.type==='localImage' ? {type:'localImage' as const,path:f.path,...(f.sourceProjectId ? {sourceProjectId:f.sourceProjectId} : {})} : {type:'localFile' as const,path:f.path,name:f.name,...(f.mimeType ? {mimeType:f.mimeType} : {}),...(f.sizeBytes ? {sizeBytes:f.sizeBytes} : {}),...(f.sourceProjectId ? {sourceProjectId:f.sourceProjectId} : {})});
    const labels = new Map<string, { label: string; projectId?: string }>();
    await Promise.all(Array.from(text.matchAll(threadToken), async match => { try { const thread = await bb.sdk.threads.get({ threadId: match[1] }); labels.set(match[1], { label: thread.title ?? match[1], projectId: thread.projectId }); } catch { /* retain the token id */ } }));
    const input = [
      ...(text.trim() ? [{type:'text' as const, mentions:mentionsForText(text, id => labels.get(id)), text}] : []),
      ...inputs,
    ];
    const result = await sendToThread({threadId,input,...(opts.sendAt ? {sendAt:opts.sendAt} : {})},opts.mode);
    const acceptedAt = Date.now();
    return {
      delivery: result.delivery,
      acceptedAt,
      answeredAt: opts.mode === 'draft' ? null : acceptedAt,
      queueId: result.delivery === 'queued' && opts.mode === 'queue' && opts.sendAt === undefined
        ? result.queuedMessage?.id ?? null : null,
    };
  }
  function checkSources(threadId:string,entries:Row[]) {
    for (const entry of entries) if (entry.item_id) {
      const item=get(entry.item_id);
      if (item.thread_id!==threadId || item.thread_deleted || item.kind==='saved') throw new Error('item cannot receive replies in this thread');
    }
  }
  // An owner answer queued behind a busy turn stays linked to its queue row (owner_answer_queue_id) until bb reports the row's
  // fate: delivered (the question joins the history) or deleted (the question is open again). bb may report the fate before
  // the answer is recorded, so the outcome list is read first.
  function recordOwnerAnswer(threadId: string, id: string, answer: string, {acceptedAt,answeredAt,queueId}: Awaited<ReturnType<typeof deliver>>) {
    const outcome = queueId === null ? undefined : sendOutcomes.get(threadId)?.get(queueId) ?? queueOutcomes.get(threadId)?.find(outcome => outcome.id === queueId);
    if (outcome?.kind === 'cancelled') {
      // The row was deleted before this answer was recorded: the question stays open; the new time only lets a client drop its optimistic hiding.
      db.prepare("UPDATE items SET updated_at=? WHERE id=? AND thread_id=? AND kind='for_me' AND status='open'").run(acceptedAt,id,threadId);
      return;
    }
    db.prepare(`UPDATE items SET status='replied',answer=?,answer_source='user',answered_at=?,updated_at=?,owner_answer_queue_id=?
      WHERE id=? AND thread_id=? AND kind='for_me' AND status='open'`).run(answer,outcome ? outcome.at : answeredAt,acceptedAt,outcome ? null : queueId,id,threadId);
    if (queueId !== null && !outcome) armLinkSweep();
  }
  // bb reported what became of a queue row: delivered, or deleted without delivery. Returns whether any question changed.
  function settleQueueLinks(threadId: string, queueId: string, kind: QueueOutcome['kind'], now: number) {
    return db.transaction(() => {
      let changed = 0;
      if (kind === 'dispatched') changed = db.prepare('UPDATE items SET owner_answer_queue_id=NULL,answered_at=?,updated_at=? WHERE thread_id=? AND owner_answer_queue_id=?').run(now,now,threadId,queueId).changes;
      else {
        // An overdue deadline is dropped so the reopened question is not auto-answered at once; reminders start over.
        changed = db.prepare(`UPDATE items SET status='open',answer=NULL,answer_source=CASE WHEN dismissed_at IS NULL THEN NULL ELSE 'agent' END,answered_at=NULL,owner_answer_queue_id=NULL,declined_at=NULL,
          deadline_at=CASE WHEN deadline_at<=? THEN NULL ELSE deadline_at END,reminders=0,reminded_at=?,updated_at=?
          WHERE thread_id=? AND owner_answer_queue_id=? AND kind='for_me' AND status='replied' AND answer_source='user'`).run(now,now,now,threadId,queueId).changes;
        changed += db.prepare('UPDATE items SET owner_answer_queue_id=NULL,updated_at=? WHERE thread_id=? AND owner_answer_queue_id=?').run(now,threadId,queueId).changes;
      }
      return changed;
    })();
  }
  // bb sends no event when a queue row's outcome is missed (e.g. while the plugin restarted), so each linked row is looked up in its
  // thread's queue once a minute. A link is dropped on proof only: an outcome event, or the row missing for LINK_ABSENT_MS with no
  // event; the question then counts as answered (as before links existed) and never reopens.
  const LINK_SWEEP_MS = 60_000, LINK_ABSENT_MS = 10 * 60_000, LINK_READ_MS = 5_000;
  const absentSince = new Map<string,number>();
  let sweepTimer: ReturnType<typeof setTimeout> | undefined, sweepAbort: AbortController | undefined, activeSweep: Promise<void> | undefined;
  const linkedQueueRows = () => db.prepare('SELECT DISTINCT thread_id AS threadId,owner_answer_queue_id AS queueId FROM items WHERE owner_answer_queue_id IS NOT NULL').all() as {threadId:string;queueId:string}[];
  function armLinkSweep() {
    // At most one sweep exists, as a timer or as a run: a link recorded during a slow run is picked up when that run ends.
    if (sweepTimer || activeSweep || disposed || migrationPending) return;
    sweepTimer = setTimeout(() => {
      sweepTimer = undefined;
      const abort = sweepAbort = new AbortController();
      activeSweep = sweepQueueLinks(abort.signal).catch(e => { if (!abort.signal.aborted) bb.log.warn(`Agent Hub queue links: ${String(e)}`); }).finally(() => {
        activeSweep = undefined; sweepAbort = undefined;
        if (!disposed && linkedQueueRows().length) armLinkSweep();
      });
    }, LINK_SWEEP_MS);
    sweepTimer.unref();
  }
  // One bounded read of a thread's queue: a stalled read counts as a failed one and cannot hold up the rest of the sweep.
  async function readQueueIds(threadId: string, stop: AbortSignal) {
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(new Error('queue read timed out')), LINK_READ_MS);
    const cancel = () => abort.abort(stop.reason ?? new Error('queue links stopped'));
    if (stop.aborted) cancel(); else stop.addEventListener('abort', cancel, {once:true});
    try {
      const rows = await Promise.race([
        Promise.resolve().then(() => bb.sdk.threads.queuedMessages.list({threadId,signal:abort.signal})),
        new Promise<never>((_,reject) => abort.signal.addEventListener('abort', () => reject(abort.signal.reason), {once:true})),
      ]);
      return new Set(rows.filter(row => row.threadId === threadId).map(row => row.id));
    } finally { clearTimeout(timer); stop.removeEventListener('abort', cancel); }
  }
  async function sweepQueueLinks(stop: AbortSignal) {
    const links = linkedQueueRows();
    for (const key of [...absentSince.keys()]) if (!links.some(link => `${link.threadId}|${link.queueId}` === key)) absentSince.delete(key);
    for (const threadId of new Set(links.map(link => link.threadId))) {
      if (stop.aborted) return;
      const mine = links.filter(link => link.threadId === threadId);
      let live: Set<string>;
      // A failed read proves nothing about the rows, and the absence must be unbroken: restart every streak of this thread.
      try { live = await readQueueIds(threadId,stop); }
      catch { if (stop.aborted) return; for (const {queueId} of mine) absentSince.delete(`${threadId}|${queueId}`); continue; }
      if (stop.aborted) return; // disposed while the read was out: change and start nothing
      let changed = false;
      const now = Date.now();
      for (const {queueId} of mine) {
        const key = `${threadId}|${queueId}`, outcome = queueOutcomes.get(threadId)?.find(outcome => outcome.id === queueId);
        if (live.has(queueId)) { absentSince.delete(key); continue; }
        if (outcome) { if (settleQueueLinks(threadId,queueId,outcome.kind,outcome.at)) changed = true; absentSince.delete(key); continue; }
        const since = absentSince.get(key) ?? now;
        absentSince.set(key,since);
        if (now - since >= LINK_ABSENT_MS) {
          if (db.prepare('UPDATE items SET owner_answer_queue_id=NULL,updated_at=? WHERE thread_id=? AND owner_answer_queue_id=?').run(now,threadId,queueId).changes) changed = true;
          absentSince.delete(key);
        }
      }
      // Each thread's changes reach open pages before the next thread is read.
      if (changed) invalidate();
    }
  }
  function applyReplies(threadId:string,entries:Row[], result: Awaited<ReturnType<typeof deliver>>) {
    for (const id of new Set(entries.map(e=>e.item_id).filter(Boolean))) {
      const linked=entries.filter(e=>e.item_id===id);
      const notes=linked.map(e=>e.note).filter(n=>n.length>0);
      const answer=(notes.length ? notes : linked.map(e=>e.quote)).join('\n\n');
      recordOwnerAnswer(threadId,id,answer,result);
    }
  }
  async function noticeThread(id?: string) {
    if (!id || id===NOTICE_THREAD) return NOTICE_THREAD;
    if (db.prepare('SELECT 1 FROM archived_threads WHERE thread_id=? UNION ALL SELECT 1 FROM sub_threads WHERE thread_id=?').get(id,id)) return NOTICE_THREAD;
    try {const thread=await bb.sdk.threads.get({threadId:id}); return thread.archivedAt || thread.deletedAt || thread.parentThreadId ? NOTICE_THREAD : id;}
    catch (e) {if (notFound(e)) return NOTICE_THREAD; throw e;}
  }
  // Notice actions. A notice is open, running (its callback is in flight here), unknown (an action is stored as
  // pending but nothing runs: it threw, timed out, or Agent Hub reloaded) or settled. Only the owner's Retry calls again.
  const noticeRuns = new Set<string>();
  const STILL_RUNNING = 'An action on this notice is still running';
  const unknownOutcome = (label: string) => `The outcome of ${label} is unknown: retry it or close anyway`;
  const noticeRow = (id: string) => db.prepare('SELECT * FROM notices WHERE id=?').get(id) as NoticeRow & {tick_id:string;plugin_id:string|null;project_id:string} | undefined;
  // Settles once: a later result or Done never overwrites the first settlement.
  const settleNotice = (id: string, by: string) => db.transaction(() => {
    const now=Date.now();
    if (!db.prepare('UPDATE notices SET settled_at=?,settled_by=?,pending=NULL WHERE id=? AND settled_at IS NULL').run(now,by,id).changes) return false;
    db.prepare('UPDATE items SET read_at=coalesce(read_at,?),updated_at=? WHERE id=?').run(now,now,id); return true;
  })();
  function noticeValue(action: NoticeAction, raw: string | undefined) {
    if (!action.input) { if (raw !== undefined) throw new Error(`${action.label} takes no value`); return undefined; }
    const value=raw?.trim() ?? '';
    if (action.input.kind==='thread' && !/^thr_[A-Za-z0-9_-]{1,196}$/.test(value)) throw new Error(`Choose a session for ${action.label}`);
    if (action.input.kind==='text' && !value) throw new Error(`${action.input.label} is required`);
    if (value.length>500) throw new Error(`${action.input.label} is longer than 500 characters`);
    return value;
  }
  const handlers = {
    async sendChat(raw:z.infer<typeof inputs.sendChat>) {
      const {mode, ...request} = inputs.sendChat.parse(raw);
      const {delivery} = await sendToThread(request, mode);
      return {ok: true as const, delivery};
    },
    // Where a click on a push about a thread went: the landing the client saw, and whether Agent Hub had just pushed that thread.
    pushLanding(raw:{threadId:string;redirected:boolean;reason:string}) {const at=notifier.pushedAt(raw.threadId); bb.log.info(`push landing thread=${raw.threadId} redirected=${raw.redirected} reason=${raw.reason} agentHubPush=${at===null ? 'none' : `${Math.round((Date.now()-at)/1000)}s ago`}`); return {ok:true as const};},
    'notifier.beat': notifier.beat,
    'config.get':config.get,
    'config.set':config.set,
    list, async counts() { await syncReadFromBb(); return counts(); },
    undoRead(raw:z.infer<typeof inputs.undoRead>) {
      const p=inputs.undoRead.parse(raw),threads=threadsOf('read_batch=? AND read_at>=?',p.batch,Date.now()-600000),count=db.prepare('UPDATE items SET read_at=NULL,read_batch=NULL WHERE read_batch=? AND read_at>=?').run(p.batch,Date.now()-600000).changes;
      invalidate(); if (count) void syncBbRead(threads,false); return {ok:true as const,count};
    },
    keepWaiting(raw:z.infer<typeof inputs.keepWaiting>) {
      const p=inputs.keepWaiting.parse(raw),item=get(p.id);
      if (item.kind!=='mine' || item.status!=='answered') throw new Error('item is not an answered question');
      return commit("UPDATE items SET status='deferred',interim=answer,interim_seq=answer_seq,answer=NULL,answer_seq=NULL,answer_source=NULL,answered_at=NULL,read_at=NULL,likely_interim=0,notify_state=0,updated_at=? WHERE id=?",Date.now(),p.id);
    },
    setInterim(raw:z.infer<typeof inputs.setInterim>) {const p=inputs.setInterim.parse(raw); get(p.id); return commit('UPDATE items SET likely_interim=? WHERE id=?',Number(p.value),p.id);},
    snooze(raw:z.infer<typeof inputs.snooze>) {
      const p=inputs.snooze.parse(raw),item=get(p.id),now=Date.now();
      if (item.kind==='saved') throw new Error('saved items cannot be snoozed');
      if (p.until!==null && (p.until<=now || p.until>now+30*86400000)) throw new Error('Snooze must be within the next 30 days');
      const result=commit('UPDATE items SET snoozed_until=?,declined_at=NULL,read_at=NULL,notify_state=?,updated_at=? WHERE id=?',p.until,p.until===null ? 1 : 0,now,p.id);
      if (p.until===null) onAttention(); wakeDue(); return result;
    },
    async retryTurn(raw:z.infer<typeof inputs.retryTurn>) {
      const p=inputs.retryTurn.parse(raw),item=get(p.id);
      if (item.kind!=='mine' || !['waiting','deferred'].includes(item.status) || item.failed_at===null || !item.attempt_request_id || item.thread_deleted) throw new Error('item has no failed attempt');
      await bb.sdk.threads.retry({threadId:item.thread_id,turnRequestId:item.attempt_request_id}); invalidate(); return {ok:true as const};
    },
    // Contact-list preferences live in plugin settings, so they follow the user across devices.
    getPreferences() {return notifier.settings.get();},
    updatePreferences(raw:unknown) {return notifier.settings.experimental_set(raw);},
    async setPreferences(raw:z.infer<typeof inputs.setPreferences>) {await notifier.settings.experimental_set(inputs.setPreferences.parse(raw)); return {ok:true as const};},
    // bb's Markdown for plugins does not render message directives, so the chat asks the built-in inline-vis plugin for
    // the page an ::inline-vis directive names (it resolves and validates the path and size exactly as bb's chat does).
    async inlinePreview(raw:z.infer<typeof inputs.inlinePreview>) {
      const p=inputs.inlinePreview.parse(raw);
      const outputSchema=z.object({kind:z.string()}).passthrough();
      try {const result=await bb.sdk.plugins.callRpc({pluginId:'inline-vis',method:'preparePreview',input:{threadId:p.threadId,file:p.file,source:p.source,embedAssets:false},outputSchema}); const parsed=inlinePreviewSchema.safeParse(result); return parsed.success ? parsed.data : {kind:'error' as const,message:'Unexpected preview'};}
      catch (e) {return {kind:'error' as const,message:(e instanceof Error ? e.message : String(e)).slice(0,500)};}
    },
    // Who waits in the Slots queue, and where; fail-soft, so without Slots nothing changes.
    async slotQueue() {
      const outputSchema=z.object({ok:z.literal(true),data:z.object({at:z.number(),localHostId:z.string(),leaseHosts:z.record(z.string(),z.object({name:z.string().nullable()})).optional(),pools:z.array(z.object({hostId:z.string(),pool:z.string(),device:z.string().optional(),queue:z.array(z.object({threadId:z.string(),createdAt:z.number()}))}))})});
      try {
        const {data}=outputSchema.parse(await bb.sdk.plugins.callRpc({pluginId:'slots',method:'status',input:{},outputSchema,signal:AbortSignal.timeout(3000)}));
        return {at:data.at,queued:data.pools.filter(pool=>pool.pool!=='service').flatMap(pool=>pool.queue.map((request,i)=>({threadId:request.threadId,pool:pool.pool,createdAt:request.createdAt,machine:pool.device ?? (pool.hostId===data.localHostId ? 'This Mac' : data.leaseHosts?.[pool.hostId]?.name ?? pool.hostId),place:i+1})))};
      } catch { return {queued:[]}; }
    },
    // Tokenomos' cost of a thread and its sub-threads; fail-soft, so Agent Hub works the same without it.
    async threadCost(raw:z.infer<typeof inputs.threadCost>) {
      const p=inputs.threadCost.parse(raw);
      try {const result=tokenomosThreads.parse(await bb.sdk.plugins.callRpc({pluginId:'tokenomos',method:'costs.threads',input:{threadIds:[p.threadId],includeDescendants:true},outputSchema:tokenomosThreads})),t=result.threads[0]; if (t) return {available:true,own:t.own,total:t.total,descendantCount:t.descendantCount};}
      catch { /* not installed, not running, or another shape */ }
      return {available:false,own:null,total:null,descendantCount:0};
    },
    // Today, last 7 days and per-model cost from Tokenomos; one failure hides all three, so the popover never shows a mix.
    async threadCostDetails(raw:z.infer<typeof inputs.threadCostDetails>) {
      const p=inputs.threadCostDetails.parse(raw);
      const sum=async(input:Record<string,any>)=>tokenomosSum.parse(await bb.sdk.plugins.callRpc({pluginId:'tokenomos',method:'costs.sum',input,outputSchema:tokenomosSum,signal:AbortSignal.timeout(3000)}));
      try {
        const [today,week,all]=await Promise.all([sum({spans:[{threadId:p.threadId,from:p.today,to:null}],includeDescendants:true}),sum({spans:[{threadId:p.threadId,from:p.week,to:null}],includeDescendants:true}),sum({threadIds:[p.threadId],includeDescendants:true,breakdown:true})]);
        return {available:true,today:today.cost,week:week.cost,models:all.models??[]};
      } catch { /* not installed, slow, or another shape */ }
      return {available:false,today:null,week:null,models:[]};
    },
    async workBoardProjects(raw:z.infer<typeof inputs.workBoardProjects>) {
      inputs.workBoardProjects.parse(raw);
      const outputSchema=z.object({projects:z.array(z.object({id:z.string(),name:z.string(),prefix:z.string()}))});
      try {const result=outputSchema.parse(await bb.sdk.plugins.callRpc({pluginId:'work-board',method:'listProjects',input:{},outputSchema})); return {available:true,projects:result.projects};}
      catch {return {available:false,projects:[]};}
    },
    async createTask(raw:z.infer<typeof inputs.createTask>) {
      const p=inputs.createTask.parse(raw),item=get(p.id);
      const outputSchema=z.discriminatedUnion('ok',[z.object({ok:z.literal(true),task:z.object({key:z.string().min(1)})}),z.object({ok:z.literal(false),error:z.object({message:z.string()})})]);
      const real=item.thread_id!==NOTICE_THREAD, path=item.project_id ? '/projects/'+item.project_id+'/threads/'+item.thread_id : '/threads/'+item.thread_id;
      const result=outputSchema.parse(await bb.sdk.plugins.callRpc({pluginId:'work-board',method:'createTask',input:{projectId:p.projectId,title:(inlineCommentPreview(item.question).split('\n').find((line:string)=>line.trim()) ?? '').trim().slice(0,120),description:[item.question,item.answer,real ? `[Open thread](${path})` : ''].filter(Boolean).join('\n\n'),...(real ? {requesterThreadId:item.thread_id} : {})},outputSchema}));
      if (!result.ok) throw new Error(result.error.message);
      commit('UPDATE items SET task_key=? WHERE id=?',result.task.key,p.id); return {key:result.task.key};
    },
    async recipients(raw:z.infer<typeof inputs.recipients>) {
      const p={...inputs.recipients.parse(raw)}; if (p.selected===NOTICE_THREAD) delete p.selected;
      if (!migrationPending && p.selected && !db.prepare('SELECT 1 FROM threads_state WHERE thread_id=? AND (last_seq>0 OR ingested_thread_updated_at IS NOT NULL)').get(p.selected)) await driver.schedule(p.selected);
      // A contact counts its own open agent questions too; explicit sub-agent asks live only in Questions.
      const contactAttention = ATTENTION_SQL;
      const chosenAttention=contactAttention.replaceAll('thread_id NOT IN','chosen.thread_id NOT IN');
      // One conversation row per thread: counts, the time, and the item its preview shows; `where` and `tail` pick the threads.
      // The preview item is read off an index: the latest that needs attention when there is one, else the latest.
      const latest=(from:string,where:string)=>`(SELECT id FROM ${from} WHERE items.thread_id=grouped.thread_id AND thread_deleted=0${where} ORDER BY updated_at DESC,id DESC LIMIT 1)`;
      const contactRows=(where:string,tail:string,...params:string[])=>db.prepare(`WITH grouped AS (
        SELECT thread_id,sum(CASE WHEN ${contactAttention} THEN 1 ELSE 0 END) AS unread,sum(CASE WHEN ${contactAttention} AND kind='for_me' THEN 1 ELSE 0 END) AS questions,max(updated_at) AS last_at
        FROM items WHERE thread_deleted=0 AND thread_id<>'${NOTICE_THREAD}' AND ${ACTIVE_THREAD_SQL} AND ${where}
        GROUP BY thread_id ${tail}
      ) SELECT grouped.*,chosen.project_id,chosen.trigger_kind,chosen.trigger_source,
        CASE WHEN ${chosenAttention} AND chosen.kind IN ('mine','update') AND chosen.status='answered' THEN chosen.answer
             WHEN ${chosenAttention} AND chosen.kind='mine' THEN 'Turn failed: '||chosen.question
             WHEN ${chosenAttention} THEN chosen.question ELSE coalesce(chosen.answer,chosen.question) END AS preview
        FROM grouped JOIN items chosen ON chosen.id=CASE WHEN grouped.unread>0
          THEN ${latest('items INDEXED BY items_open',` AND ${OPEN_ITEM_SQL} AND ${contactAttention}`)}
          ELSE ${latest('items','')} END`).all(...params) as Row[];
      // shortcut: show at most 200 conversations; paginate when larger inboxes need it.
      // A thread with only agent questions lives in Questions; an open top-level chat stays listed.
      const rows=contactRows('thread_id NOT IN (SELECT thread_id FROM sub_threads)',"HAVING sum(kind<>'for_me')>0 OR thread_id=? ORDER BY (thread_id=?) DESC,(unread>0) DESC,last_at DESC,thread_id LIMIT 200",p.selected ?? '',p.selected ?? '');
      // Pinned contacts, sub-sessions included, each with its own count however many there are; a pinned thread without items still gets a row.
      const pinnedIds=[...new Set(p.pinned ?? [])], pinnedRows=pinnedIds.length ? contactRows('thread_id IN (SELECT value FROM json_each(?))','',JSON.stringify(pinnedIds)) : [];
      const gone=new Set(pinnedIds.length ? (db.prepare(`SELECT thread_id FROM archived_threads WHERE thread_id IN (SELECT value FROM json_each(?)) UNION SELECT thread_id FROM items WHERE thread_deleted=1 AND thread_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(pinnedIds),JSON.stringify(pinnedIds)) as Row[]).map(r=>r.thread_id) : []);
      for (const id of pinnedIds) if (!gone.has(id) && !pinnedRows.some(r=>r.thread_id===id)) pinnedRows.push({thread_id:id,unread:0,questions:0,last_at:0,preview:''});
      // A top-level thread waiting for its first events (e.g. queued behind bb's concurrency limit) is listed, as bb's sidebar lists it.
      for (const r of db.prepare(`SELECT thread_id,updated_at FROM threads_state s WHERE thread_id<>'${NOTICE_THREAD}' AND ${ACTIVE_THREAD_SQL} AND thread_id NOT IN (SELECT thread_id FROM sub_threads) AND NOT EXISTS (SELECT 1 FROM items WHERE items.thread_id=s.thread_id)`).all() as Row[]) if (rows.length<200 && !rows.some(x=>x.thread_id===r.thread_id)) rows.push({thread_id:r.thread_id,unread:0,last_at:r.updated_at,preview:''});
      // The open chat stays listed even without items yet, unless it was archived or deleted.
      if (p.selected && !rows.some(r=>r.thread_id===p.selected) && !db.prepare('SELECT 1 FROM archived_threads WHERE thread_id=? UNION ALL SELECT 1 FROM items WHERE thread_id=? AND thread_deleted=1 UNION ALL SELECT 1 FROM sub_threads WHERE thread_id=?').get(p.selected,p.selected,p.selected)) {if(rows.length===200) rows.pop(); rows.push({thread_id:p.selected,unread:0,last_at:0,preview:''});}
      rows.sort((a,b)=>Number(b.unread>0)-Number(a.unread>0) || b.last_at-a.last_at || a.thread_id.localeCompare(b.thread_id));
      const threads=rows.length || pinnedRows.length ? await displayThreads([...rows,...pinnedRows].map(r=>r.thread_id)) : [];
      const projects=rows.length || pinnedRows.length ? await displayProjects() : [];
      const threadMap=new Map(threads.map(t=>[t.id,t]));
      // Reading a thread in bb counts as reading it here: what arrived before bb's lastReadAt was seen there.
      // Unread replies to the owner in sub-sessions: they badge the sub-session row and its contact, not a contact of their own.
      const subRows=db.prepare(`SELECT thread_id,count(*) AS unread FROM items INDEXED BY items_open WHERE thread_id IN (SELECT thread_id FROM sub_threads) AND kind='mine' AND spawned=0 AND answers_ask=0 AND ${OPEN_ITEM_SQL} AND ${ATTENTION_SQL} GROUP BY thread_id LIMIT 200`).all() as {thread_id:string;unread:number}[];
      const unreadIds=[...rows.filter(r=>r.unread>0).map(r=>r.thread_id as string),...subRows.map(r=>r.thread_id)].slice(0,200);
      const pinnedUnread=pinnedRows.filter(r=>r.unread>0 && !unreadIds.includes(r.thread_id)).map(r=>r.thread_id as string);
      const fresh=unreadIds.length || pinnedUnread.length ? await listThreads([...unreadIds,...pinnedUnread]) : [];
      const readTimes=new Map(fresh.map(t=>[t.id,t.lastReadAt]));
      // A pinned thread may also be a main or sub-session row: the read is applied once and lowers both.
      const shown=[...rows,...subRows,...pinnedRows];
      const marked=await applyBbReads(new Map(shown.flatMap(r=>{const readAt=readTimes.get(r.thread_id); return r.unread>0 && readAt ? [[r.thread_id as string,readAt] as const] : [];})));
      for (const r of shown) r.unread=Math.max(0,r.unread-(marked.get(r.thread_id) ?? 0));
      const subUnread=Object.fromEntries(subRows.filter(r=>r.unread>0).map(r=>[r.thread_id,r.unread]));
      if (marked.size) invalidate();
      const projectMap=new Map(projects.map(p=>[p.id,p]));
      const mentioned=[...new Set([...rows,...pinnedRows].flatMap(r=>[...((r.preview ?? '') as string).matchAll(/(?:@thread:|^\[bb message from thread:)(thr_[A-Za-z0-9_-]+)/g)].map(m=>m[1]!)))].filter(id=>!threadMap.has(id)).slice(0,200);
      if (mentioned.length) threads.push(...await displayThreads(mentioned));
      for(const t of threads) threadMap.set(t.id,t);
      // A quote reply previews as its note (the quote is context, as in a messenger); a bare quote as its text without '>'.
      const unquote=(text:string)=>{const note=text.split('\n').filter(line=>!/^\s*>/.test(line)).join('\n').trim(); return note || text.replace(/^\s*>[ \t]?/gm,'');};
      const names=await pluginNames();
      // A plugin's or an automation's message previews as "Plugin name: text", without the sender's leading [tag], as its chat card shows it.
      // Another thread's message previews as "Sender: text", as its chat card names the sender instead of the [bb message from …] header.
      const previewFor = (r: Row) => {
        const text = (r.preview ?? '') as string;
        if (r.trigger_kind !== 'plugin' || r.trigger_source !== 'spawn-gate') return text;
        const body = spawnGateMessageBody(text);
        if (body === text || body.startsWith('[bb message from plugin:spawn-gate]')) return body;
        return `[bb message from plugin:spawn-gate]\n\n${body}`;
      };
      const plain=(text:string)=>unquote(text.replace(/^\[bb message from thread:(thr_[A-Za-z0-9_-]+)\]\s*/,(_,id:string)=>threadMap.get(id)?.title ? `${threadMap.get(id)!.title}: ` : '').replace(/^\[bb (?:message from plugin:([\w.-]+)|automation\b[^\]\n]*)\]\s*(?:\[(?![A-Z][A-Z0-9]*-\d)[^\]\n]{2,40}\](?![(:])\s+)?/,(_,id:string|undefined)=>`${names.get(id ?? 'automations') ?? id ?? 'Automations'}: `)).replace(/^\s*(?:#{1,6}|[-*+]|\d+[.)])\s+/gm,'').replace(/@thread:(thr_[A-Za-z0-9_-]+)(?:#msg=\d+)?/g,(_,id:string)=>'@'+(threadMap.get(id)?.title ?? 'thread')).replace(/\[([^\]]+)\]\([^)\s]+\)/g,'$1').replace(/\*\*|`/g,'').replace(/\s+/g,' ').trim();
      // Threads with open questions to the owner, so contacts can surface a sub-session that asks under its collapsed parent,
      // and a collapsed group can count them.
      const openRows=db.prepare(`SELECT thread_id,count(*) AS open FROM items WHERE kind='for_me' AND status='open' AND dismissed_at IS NULL AND declined_at IS NULL AND thread_deleted=0 AND ${ACTIVE_THREAD_SQL} AND ${OWNER_ITEM_SQL} GROUP BY thread_id`).all() as {thread_id:string;open:number}[];
      const asking=openRows.map(r=>r.thread_id), openQuestions=Object.fromEntries(openRows.map(r=>[r.thread_id,r.open]));
      const recipient=(r:Row)=>{const t=threadMap.get(r.thread_id),projectId=t?.projectId ?? r.project_id ?? null; return {threadId:r.thread_id,threadTitle:t?.title ?? null,projectId,projectName:projectMap.get(projectId)?.name ?? null,unread:r.unread,questions:r.questions,lastAt:r.last_at,preview:plain(inlineCommentPreview(previewFor(r).replace(/<!--[\s\S]*?-->\s*/g,''))).slice(0,160)};};
      return {asking,openQuestions,subUnread,recipients:rows.map(recipient),pinned:pinnedRows.map(recipient)};
    },
    // A UI crash caught by the app's CrashGuard, so its stack reaches `bb plugin logs agent-hub`.
    logClientError(raw:z.infer<typeof inputs.logClientError>) {const p=inputs.logClientError.parse(raw); bb.log.error(`Agent Hub UI crash (${p.where}): ${p.message}${p.stack ? `\n${p.stack}` : ''}`); return {ok:true as const};},
    queueStamp(raw:z.infer<typeof inputs.queueStamp>) {
      const {threadId} = inputs.queueStamp.parse(raw);
      return {stamp:queueStamps.get(threadId) ?? 0, outcomes:queueOutcomes.get(threadId)?.filter(outcome => Date.now() - outcome.at < QUEUE_OUTCOME_MS) ?? []};
    },
    // Which of these queue rows hold an owner's answer to an agent question, and whether an answer to the thread is being sent
    // right now (its queue row is visible before the link is recorded). Read from the database, so no loaded page matters.
    queueRowLinks(raw:z.infer<typeof inputs.queueRowLinks>) {
      const {threadId,ids,itemIds}=inputs.queueRowLinks.parse(raw);
      const linked=ids.length ? (db.prepare('SELECT DISTINCT owner_answer_queue_id AS id FROM items WHERE thread_id=? AND owner_answer_queue_id IN (SELECT value FROM json_each(?))').all(threadId,JSON.stringify(ids)) as {id:string}[]).map(row=>row.id) : [];
      // The real state of the questions a client still shows from an older snapshot: a link that is gone means delivered or open again.
      const items=itemIds.length ? (db.prepare('SELECT id,status,answered_at AS answeredAt,owner_answer_queue_id AS ownerAnswerQueueId FROM items WHERE thread_id=? AND id IN (SELECT value FROM json_each(?))').all(threadId,JSON.stringify(itemIds)) as {id:string;status:'waiting'|'deferred'|'answered'|'open'|'replied'|'saved';answeredAt:number|null;ownerAnswerQueueId:string|null}[]) : [];
      return {linked,replying:sending.has(threadId),items};
    },
    contextStamp(raw:z.infer<typeof inputs.contextStamp>) {return contextStamps.get(inputs.contextStamp.parse(raw).threadId) ?? {stamp:0,compactedAt:null};},
    async markThreadRead(raw:z.infer<typeof inputs.markThreadRead>) {const p=inputs.markThreadRead.parse(raw), result=markRead({all:true,threadId:p.threadId}); await syncBbRead([p.threadId],true); return result;},
    async pools(raw:z.infer<typeof inputs.pools>) {
      inputs.pools.parse(raw);
      const rows=db.prepare('SELECT * FROM pool_entries ORDER BY created_at,rowid').all() as Row[];
      const ids=[...new Set(rows.map(r=>r.thread_id as string))];
      const threads=ids.length ? await bb.sdk.threads.list({threadIds:ids,includeHidden:true,limit:200}) : [];
      return {pools:ids.map(threadId=>{
        const thread=threads.find(t=>t.id===threadId);
        return {threadId,threadTitle:thread?.title ?? null,projectId:thread?.projectId ?? null,entries:rows.filter(r=>r.thread_id===threadId).map(r=>({id:r.id,threadId,quote:r.quote,quoteSeq:r.quote_seq,itemId:r.item_id,note:r.note,attachments:JSON.parse(r.attachments as string) as Attachment[],revision:r.revision,createdAt:r.created_at,updatedAt:r.updated_at}))};
      })};
    },
    async poolAdd(raw:z.infer<typeof inputs.poolAdd>) {
      const p=inputs.poolAdd.parse(raw);
      await bb.sdk.threads.get({threadId:p.threadId});
      checkSources(p.threadId,[{item_id:p.itemId}]);
      const id='pool_'+randomUUID(),now=Date.now();
      db.prepare('INSERT INTO pool_entries(id,thread_id,quote,quote_seq,item_id,note,attachments,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id,p.threadId,p.quote,p.quoteSeq ?? null,p.itemId ?? null,p.note ?? '',JSON.stringify(p.attachments ?? []),now,now);
      invalidatePools(); return {id};
    },
    poolUpdate(raw:z.infer<typeof inputs.poolUpdate>) {
      const p=inputs.poolUpdate.parse(raw);
      if (!db.prepare('UPDATE pool_entries SET note=?,attachments=COALESCE(?,attachments),revision=revision+1,updated_at=? WHERE id=? AND revision=?').run(p.note,p.attachments ? JSON.stringify(p.attachments) : null,Date.now(),p.id,p.revision).changes) throw new Error('Pool entry changed or removed — refresh before editing');
      invalidatePools(); return {revision:p.revision+1};
    },
    poolRemove(raw:z.infer<typeof inputs.poolRemove>) {
      const p=inputs.poolRemove.parse(raw); db.prepare('DELETE FROM pool_entries WHERE id=?').run(p.id); invalidatePools(); return {ok:true as const};
    },
    async quoteReply(raw:z.infer<typeof inputs.quoteReply>) {
      const p=inputs.quoteReply.parse(raw);
      return guarded(p.threadId,async()=>{
        await bb.sdk.threads.get({threadId:p.threadId});
        const entries=[{quote:p.quote,note:p.text,item_id:p.itemId}]; checkSources(p.threadId,entries);
        const result=await deliver(p.threadId,buildReplyMessage(entries),p.attachments,p.send);
        db.transaction(()=>applyReplies(p.threadId,entries,result))(); invalidate(); return {delivery:result.delivery};
      });
    },
    async poolSend(raw:z.infer<typeof inputs.poolSend>) {
      const p=inputs.poolSend.parse(raw);
      return guarded(p.threadId,async()=>{
        await bb.sdk.threads.get({threadId:p.threadId});
        const entries=(db.prepare('SELECT * FROM pool_entries WHERE thread_id=? ORDER BY created_at,rowid').all(p.threadId) as Row[]).filter(entry=>!p.ids || p.ids.includes(entry.id));
        if (!entries.length) throw new Error('Pool is empty');
        checkSources(p.threadId,entries);
        const text=buildReplyMessage(entries as {quote:string;note:string}[]);
        const files=entries.flatMap(e=>JSON.parse(e.attachments as string) as Attachment[]);
        if (!text && !files.length) throw new Error('Nothing to send — write a reply first');
        const result=await deliver(p.threadId,text,files,p.send);
        let keptEdited=0;
        db.transaction(()=>{
          for (const entry of entries) {
            db.prepare('DELETE FROM pool_entries WHERE id=? AND revision=?').run(entry.id,entry.revision);
            if (db.prepare('SELECT 1 FROM pool_entries WHERE id=?').get(entry.id)) keptEdited++;
          }
          applyReplies(p.threadId,entries,result);
        })();
        invalidatePools(); invalidate(); return {delivery:result.delivery,sent:entries.length,keptEdited};
      });
    },
    markRead: markReadFromUi,
    // The owner's messages in a chat. A sub-session's opening message is its parent's brief, not the owner's words.
    async ownMessages(raw: z.infer<typeof inputs.ownMessages>) {
      const {threadId}=inputs.ownMessages.parse(raw);
      const stored=db.prepare("SELECT question_seq,question,answers_ask,spawned,created_at FROM items WHERE thread_id=? AND kind='mine' AND question_seq IS NOT NULL ORDER BY question_seq").all(threadId) as Row[];
      const first=stored[0]?.question_seq as number | undefined;
      // The first import of a chat covers its newest events only, so what is older than the first stored message is read from bb.
      const older: Row[]=[];
      for await (const events of driver.older(threadId,first,'client/turn/requested')) {
        for (const e of events) {
          const d=e.data as any, request=turnRequest(d);
          if (request.own) older.unshift({question_seq:e.seq,question:request.text,answers_ask:0,spawned:Number(d.source==='spawn'),created_at:e.createdAt} as Row);
        }
      }
      let rows=[...older,...stored];
      // A reply opens with a quote of what it answers. A question asked in chat before the first import has no stored row,
      // so a quote that no stored question settles is looked for in the agent's messages from before the stored ones.
      let quoting: {row:Row;quote:string;key:string}[]=[];
      for (const row of rows) {
        const quote=openingQuote(row.question as string);
        if (!quote) continue;
        const key=`${threadId}:${row.question_seq}:${quote}`;
        if (answersStored(db,threadId,quote,row.created_at as number)) row.answers_ask=1;
        if (row.answers_ask) continue;
        if (foundInHistory.has(key)) row.answers_ask=Number(foundInHistory.get(key));
        else quoting.push({row,quote,key});
      }
      if (quoting.length) {
        const searched=quoting, before=Math.min(first ?? Infinity,Math.max(...quoting.map(q=>q.row.question_seq as number)));
        for await (const events of driver.older(threadId,before,'item/completed')) {
          for (const e of events) {
            const item=(e.data as any).item;
            const question=item?.type==='agentMessage' && !item.parentToolCallId && typeof item.text==='string' ? chatQuestion(item.text) : null;
            if (question) for (const q of quoting) if (e.seq<(q.row.question_seq as number) && question.includes(q.quote)) q.row.answers_ask=1;
          }
          quoting=quoting.filter(q=>!q.row.answers_ask);
          if (!quoting.length) break;
        }
        for (const q of searched) foundInHistory.set(q.key,!!q.row.answers_ask);
      }
      if (rows.some(r=>r.spawned) && await bornUnderParent(threadId)) rows=rows.filter(r=>!r.spawned);
      return {messages:rows.map(r=>({seq:r.question_seq as number,answer:!!r.answers_ask}))};
    },
    owed(raw: z.infer<typeof inputs.owed>) {
      const {threadId}=inputs.owed.parse(raw);
      return driver.withThread(threadId,() => {
        expireOwed(threadId);
        const rows=db.prepare("SELECT id,question,created_at,interim FROM items WHERE thread_id=? AND kind='mine' AND status='deferred' AND dismissed_at IS NULL AND thread_id NOT IN (SELECT thread_id FROM sub_threads) ORDER BY created_at,id").all(threadId) as Row[];
        return {items:rows.map(r=>({id:r.id,question:r.question,createdAt:r.created_at,interim:!!r.interim}))};
      });
    },
    settleOwed(raw: z.infer<typeof inputs.settleOwed>) {
      const p=inputs.settleOwed.parse(raw), item=get(p.id), now=Date.now();
      if (item.kind!=='mine' || item.status!=='deferred' || item.dismissed_at!==null) throw new Error('item is not owed');
      return p.action==='answered'
        ? commit("UPDATE items SET status='answered',answered_at=?,answer_source='user',resolve_turn_id=NULL,wait_children=NULL,failed_at=NULL,updated_at=? WHERE id=?",now,now,p.id)
        : commit('UPDATE items SET dismissed_at=?,wait_children=NULL,updated_at=? WHERE id=?',now,now,p.id);
    },
    setPinned(raw: z.infer<typeof inputs.setPinned>) {const p=inputs.setPinned.parse(raw); get(p.id); return commit('UPDATE items SET pinned=?,updated_at=? WHERE id=?',Number(p.pinned),Date.now(),p.id);},
    setDismissed(raw: z.infer<typeof inputs.setDismissed>) {
      const p=inputs.setDismissed.parse(raw), item=get(p.id), now=Date.now();
      // Won't reply is not an answer: the question stays open and listed for the agent; only the owner's attention is quieted.
      if (p.dismissed && item.kind==='for_me' && item.status==='open' && !item.chat_asked && item.dismissed_at===null) return commit('UPDATE items SET declined_at=?,notify_state=0,snoozed_until=NULL,updated_at=? WHERE id=?',now,now,p.id);
      return commit('UPDATE items SET dismissed_at=?,wait_children=CASE WHEN ? THEN NULL ELSE wait_children END,updated_at=? WHERE id=?',p.dismissed ? Date.now() : null,Number(p.dismissed),Date.now(),p.id);},
    async reply(raw: z.infer<typeof inputs.reply>) {
      const p=inputs.reply.parse(raw), threadId=get(p.id).thread_id as string;
      return guarded(threadId,async()=>{
        const item=get(p.id);
        if (item.thread_deleted || item.kind==='saved' || item.kind==='update') throw new Error('item cannot receive replies');
        if (item.kind==='for_me' && item.status!=='open') throw new Error('question already replied');
        const result=await deliver(threadId,buildReplyMessage([{quote:item.question,note:p.text}]),p.attachments,p.send);
        if (item.kind==='for_me') {
          recordOwnerAnswer(threadId,p.id,p.text,result);
          invalidate();
        }
        return {delivery:result.delivery};
      });
    },
    // The manager thread when it can show the notice; otherwise the placeholder, so the report still reaches the owner.
    async notice(raw: z.infer<typeof inputs.notice>, context?: {experimental_caller?: {kind:'plugin';pluginId:string} | {kind:'client'}}) {
      const p=inputs.notice.parse(raw), caller=context?.experimental_caller;
      if (migrationPending) throw new Error('Agent Hub migration failed; restart to retry before writing');
      const id='ans_'+createHash('sha256').update(JSON.stringify([p.source,p.tickId])).digest('hex');
      // A repeat stores nothing, so its actions are neither checked nor kept.
      if (db.prepare('SELECT 1 FROM notices WHERE id=?').get(id)) return {id,created:false};
      const actions=p.actions===undefined ? undefined : noticeActionsSchema.parse(p.actions);
      // Actions call back the plugin that sent the notice, so only a verified plugin caller may attach them.
      if (actions?.length && caller?.kind!=='plugin') throw new Error('Notice actions need a plugin caller');
      const threadId=await noticeThread(p.threadId), now=Date.now();
      // The insert is re-checked here: a concurrent call with the same key may have committed during the lookup above.
      const created=db.transaction(()=>{
        if (!db.prepare('INSERT OR IGNORE INTO notices(id,source,tick_id,project_id,manager_thread_id,body,bytes,created_at,plugin_id,actions) VALUES (?,?,?,?,?,?,?,?,?,?)').run(id,p.source,p.tickId,p.projectId,p.threadId ?? null,p.markdown,Buffer.byteLength(p.markdown),now,caller?.kind==='plugin' ? caller.pluginId : null,actions?.length ? JSON.stringify(actions) : null).changes) return false;
        db.prepare("INSERT INTO items(id,kind,thread_id,project_id,status,question,answer,answer_source,answered_at,asks,notify_state,trigger_kind,trigger_source,created_at,updated_at) VALUES (?,'update',?,?,'answered',?,?,'agent',?,1,1,'plugin',?,?,?)").run(id,threadId,p.projectId,p.title,p.markdown.length>NOTICE_PREVIEW ? p.markdown.slice(0,NOTICE_PREVIEW)+'\n\n… (truncated)' : p.markdown,now,p.source,now,now);
        return true;
      })();
      if (created) {invalidate(); onAttention();}
      return {id,created};
    },
    noticeBody(raw: z.infer<typeof inputs.noticeBody>) {
      const row=db.prepare('SELECT body FROM notices WHERE id=?').get(inputs.noticeBody.parse(raw).id) as {body:string}|undefined;
      if (!row) throw new Error('notice not found');
      return {markdown:row.body};
    },
    async noticeAction(raw: z.infer<typeof inputs.noticeAction>) {
      const p=inputs.noticeAction.parse(raw), n=noticeRow(p.id);
      if (!n) throw new Error('notice not found');
      if (n.settled_at!==null) throw new Error('This notice is already settled');
      if (noticeRuns.has(p.id)) throw new Error(STILL_RUNNING);
      const actions=JSON.parse(n.actions ?? '[]') as NoticeAction[], action=actions.find(a=>a.id===p.action), pending=n.pending ? JSON.parse(n.pending) as Pending : null;
      if (!action || !n.plugin_id) throw new Error('This notice has no such action');
      let value: string | undefined, attemptId: string=randomUUID();
      // Unknown outcome: only the same action again, with the value and attemptId of the first attempt, which stay on the server.
      // A new choice after a refusal gets a new attemptId, so the plugin can accept corrected input.
      if (pending) {
        if (pending.action!==action.id) throw new Error(unknownOutcome(actions.find(a=>a.id===pending.action)?.label ?? pending.action));
        if (p.value!==undefined && noticeValue(action,p.value)!==pending.value) throw new Error(`${action.label} is retried with the value of the first attempt`);
        value=pending.value; attemptId=pending.attemptId;
      } else value=noticeValue(action,p.value);
      // Claimed before the first await, so no other client's call can slip in between.
      noticeRuns.add(p.id);
      db.prepare('UPDATE notices SET pending=? WHERE id=?').run(JSON.stringify({action:action.id,...(value!==undefined ? {value} : {}),attemptId,at:Date.now()}),p.id);
      invalidate();
      const pluginId=n.plugin_id, run=(async () => {
        const abort=new AbortController(), timer=setTimeout(()=>abort.abort(new Error('notice action timed out')),NOTICE_ABORT_MS);
        let result: z.infer<typeof noticeCallbackOutput>;
        try {
          // Raced against the abort too, so a late answer from a callee that ignores the signal changes nothing here.
          result=noticeCallbackOutput.parse(await Promise.race([
            bb.sdk.plugins.callRpc({pluginId,method:action.method,input:{noticeId:p.id,attemptId,source:n.source,tickId:n.tick_id,projectId:n.project_id,action:action.id,...(value!==undefined ? {value} : {})},outputSchema:noticeCallbackOutput,signal:abort.signal}),
            new Promise<never>((_,reject)=>abort.signal.addEventListener('abort',()=>reject(abort.signal.reason),{once:true})),
          ]));
        } catch (e) {
          bb.log.warn(`Agent Hub notice action ${action.id} on ${p.id}: outcome unknown: ${String(e)}`);
          throw new Error(unknownOutcome(action.label));
        } finally { clearTimeout(timer); noticeRuns.delete(p.id); invalidate(); }
        const message=result.message?.trim().slice(0,500) || null;
        if (result.ok) { settleNotice(p.id,action.id); invalidate(); return {message}; }
        db.prepare('UPDATE notices SET pending=NULL WHERE id=? AND settled_at IS NULL').run(p.id); invalidate();
        throw new Error(message ?? 'The plugin refused this action');
      })();
      // The owner hears back within 20 s; the call keeps the notice running until it ends, and its result still applies.
      let late: ReturnType<typeof setTimeout> | undefined;
      const answer=await Promise.race([run,new Promise<'late'>(resolve=>{late=setTimeout(()=>resolve('late'),NOTICE_ANSWER_MS);})]).finally(()=>clearTimeout(late));
      if (answer==='late') { run.catch(()=>{}); throw new Error('The plugin has not answered yet; it may still apply the action'); }
      return answer;
    },
    noticeDone(raw: z.infer<typeof inputs.noticeDone>) {
      const p=inputs.noticeDone.parse(raw), n=noticeRow(p.id);
      if (!n) throw new Error('notice not found');
      if (n.settled_at!==null) return {ok:true as const};
      if (noticeRuns.has(p.id)) throw new Error(STILL_RUNNING);
      // Close anyway settles here only; whatever the unknown action did at the source stays.
      if (n.pending && !p.force) { const pending=JSON.parse(n.pending) as Pending; throw new Error(unknownOutcome((JSON.parse(n.actions ?? '[]') as NoticeAction[]).find(a=>a.id===pending.action)?.label ?? pending.action)); }
      if (settleNotice(p.id,'done')) invalidate();
      return {ok:true as const};
    },
    async save(raw: z.infer<typeof inputs.save>) {
      const p=inputs.save.parse(raw);
      const key=createHash('sha256').update(`${p.threadId}|${p.seq}|${p.text}`).digest('hex');
      const existing=db.prepare("SELECT id FROM items WHERE kind='saved' AND dedupe_key=?").get(key) as {id:string} | undefined;
      if (existing) return {...existing,created:false};
      const thread=await bb.sdk.threads.get({threadId:p.threadId});
      const id='ans_'+randomUUID(), now=Date.now();
      commit("INSERT OR IGNORE INTO items(id,kind,thread_id,project_id,status,question,question_seq,answer,read_at,dedupe_key,created_at,updated_at) VALUES (?,'saved',?,?,'saved',?,?,?,?,?,?,?)",id,p.threadId,thread.projectId,cap(p.text,4000),p.seq,p.text,now,key,now,now);
      const saved=db.prepare('SELECT id FROM items WHERE dedupe_key=?').get(key) as {id:string};
      return {...saved,created:saved.id===id};
    },
  };
  function listOpenQuestions(threadId: string) {
    const now = Date.now();
    expireOwed(threadId);
    const rows=db.prepare("SELECT id,question,note,created_at FROM items WHERE thread_id=? AND kind='mine' AND status IN ('waiting','deferred') AND dismissed_at IS NULL ORDER BY created_at DESC LIMIT 20").all(threadId) as Row[];
    const asked=db.prepare("SELECT id,question,created_at FROM items WHERE thread_id=? AND kind='for_me' AND status='open' AND dismissed_at IS NULL ORDER BY created_at DESC LIMIT 20").all(threadId) as Row[];
    const line=(r:Row)=>`${r.id} ${Math.max(0,Math.floor((now-r.created_at)/1000))}s ${r.question.slice(0,160)}${r.note ? ' — '+r.note : ''}`;
    return [rows.length ? rows.map(line).join('\n') : 'No pending questions.',asked.length ? 'Your open questions to the user:\n'+asked.map(line).join('\n') : ''].filter(Boolean).join('\n');
  }
  function hasLateOpenQuestion(threadId: string, now: number) {
    return !!db.prepare(`SELECT 1 FROM items
      WHERE thread_id=? AND kind='for_me' AND status='open' AND created_at<=?
        AND dismissed_at IS NULL AND declined_at IS NULL AND thread_deleted=0 LIMIT 1`).get(threadId,now-OWNER_QUEUE_HINT_DELAY_MS);
  }
  function queueReadHint(threadId: string) {
    return `Check your queue: \`bb thread queue list ${threadId} --json\`. If Agent Hub shows a matching queue ID, read that reply. Otherwise keep waiting and check again later. Leave the queue unchanged.`;
  }
  async function pendingOwnerAnswers(threadId: string, now: number) {
    const where = "thread_id=? AND kind='for_me' AND status='replied' AND answer_source='user' AND owner_answer_queue_id IS NOT NULL AND dismissed_at IS NULL";
    if (!db.prepare(`SELECT 1 FROM items WHERE ${where} LIMIT 1`).get(threadId)) return {text:'',late:false};
    const signal = AbortSignal.timeout(1000);
    const queue = await Promise.race([
      Promise.resolve().then(() => bb.sdk.threads.queuedMessages.list({threadId,signal})).catch(() => null),
      new Promise<null>(resolve => signal.addEventListener('abort', () => resolve(null), {once:true})),
    ]);
    const active = queue === null ? '' : ' AND owner_answer_queue_id IN (SELECT value FROM json_each(?))';
    const args = queue === null ? [threadId] : [
      threadId, JSON.stringify(queue.filter(row => row.threadId===threadId).map(row => row.id)),
    ];
    const rows = db.prepare(`SELECT id,question,answered_at,owner_answer_queue_id FROM items WHERE ${where}${active} ORDER BY answered_at DESC,id DESC LIMIT 20`).all(...args) as {
      id:string; question:string; answered_at:number|null; owner_answer_queue_id:string;
    }[];
    if (!rows.length) return {text:'',late:false};
    const label = queue === null ? 'Owner answered; delivery unconfirmed:' : 'Owner answered; delivery pending:';
    const lines = rows.map(row => {
      const match = queue === null ? '' : ` [queue ID: ${row.owner_answer_queue_id}]`;
      return `${row.id}${match} ${row.question.slice(0,160)}`;
    });
    return {
      text: [label,...lines].join('\n'),
      late: rows.some(row => row.answered_at!==null && row.answered_at<=now-OWNER_QUEUE_HINT_DELAY_MS),
    };
  }
  bb.rpc.register(rpcContract,handlers);
  for (const method of Object.keys(toolInputs) as (keyof typeof toolInputs)[]) {
    // Short on purpose: these load into every turn; the detail lives in the agent-hub skill, and bad input is refused with the fix.
    bb.agents.registerTool({name:`agent_hub_${method}`,description:{list:'This thread’s pending owner messages (ids for agent_hub_defer and agent_hub_resolve), your open questions to the owner (ids for agent_hub_withdraw), and owner answers awaiting delivery. No arguments.',withdraw:'Withdraw your own unanswered question of this thread once it needs no answer. id and reason are required; it stays in the owner’s history.',defer:'Defer an owner message to a later turn, e.g. while delegated work runs. Without id: this thread’s newest waiting message.',resolve:'When a deferred answer arrives: call agent_hub_list, then this with the listed id. This turn’s final message becomes the answer.',report:'Show this turn’s final message in the user’s history as a report, not a background update: a result the owner awaits or work handed to them, when no question of theirs is pending. Without this call the user sees no mark on a reply to a message they did not send. Not for updates between sessions. No arguments.',ask:'Ask the owner. You must use this instead of asking in your reply; then end the turn. The answer arrives as a user message quoting the question. Pass options for known choices or outcomes (e.g. Done or Could not complete); omit options for a free-text answer. Use question for one ask or questions for 2–10 parts. Options: 1–6, multiSelect, recommended (one option), reason. Urgency: blocking, normal or low. deadlineMinutes auto-answers with recommended or Your call for a part without one. Details: agent-hub skill.'}[method],parameters:toolInputs[method],
      async execute(raw,ctx) {
        if (migrationPending) throw new Error('Agent Hub migration failed; restart to retry before writing');
        const p=toolInputs[method].parse(raw);
        if (method==='list') {
          const text = await driver.withThread(ctx.threadId, () => listOpenQuestions(ctx.threadId));
          const now = Date.now();
          const delivery = await pendingOwnerAnswers(ctx.threadId,now);
          const hint = delivery.late || hasLateOpenQuestion(ctx.threadId,now) ? `\n\n${queueReadHint(ctx.threadId)}` : '';
          const budget = 2000-hint.length;
          if (!delivery.text) return cap(text,budget)+hint;
          const questions = cap(text,Math.min(1500,budget-498));
          return `${questions}\n\n${cap(delivery.text,budget-questions.length-2)}${hint}`;
        }
        return driver.withThread(ctx.threadId,() => {
          const now=Date.now();
          if (method==='ask') {
            const hint = hasLateOpenQuestion(ctx.threadId,now) ? `\n\n${queueReadHint(ctx.threadId)}` : '';
            const id='ans_'+randomUUID();
            const ask=p as z.infer<typeof toolInputs.ask>;
            // Several questions or checkboxes go to bb's question form; the text keeps every part for the quote, push and search.
            const form=ask.questions ? ask.questions.map((q,i)=>formQuestion(`q${i+1}`,q.question,q)) : ask.multiSelect ? [formQuestion('q1',ask.question!,ask)] : null;
            const text=ask.questions ? `${ask.question ? ask.question+'\n\n' : ''}${ask.questions.map((q,i)=>`${i+1}. ${q.header ? `**${q.header}.** ` : ''}${q.question}`).join('\n')}` : ask.question!;
            const turn=(db.prepare('SELECT active_turn_id FROM threads_state WHERE thread_id=?').get(ctx.threadId) as Row|undefined)?.active_turn_id ?? null, deadline=ask.deadlineMinutes===undefined ? null : now+ask.deadlineMinutes*60000;
            const candidates=turn ? db.prepare("SELECT * FROM items WHERE thread_id=? AND turn_id=? AND kind='for_me' AND chat_asked=0 AND status='open' AND dismissed_at IS NULL ORDER BY created_at DESC,rowid DESC").all(ctx.threadId,turn) as Row[] : [];
            const added=form ?? [formQuestion('q1',ask.question!,ask)], partsText=(parts:FormQuestion[])=>parts.map((q,i)=>`${i+1}. ${q.shortLabel ? `**${q.shortLabel}.** ` : ''}${q.prompt}`).join('\n');
            // A chat-question warning queued before Agent Hub stopped sending them started this turn: the ask replaces the copy
            // Agent Hub caught in the reply, so the owner gets one question.
            const caught=turn && !sending.has(ctx.threadId) && (db.prepare('SELECT question FROM turn_updates WHERE thread_id=? AND turn_id=?').get(ctx.threadId,turn) as Row|undefined)?.question?.match(LEGACY_CHAT_QUESTION_WARNING) ? db.prepare("SELECT id FROM items WHERE thread_id=? AND kind='for_me' AND chat_asked=1 AND status='open' AND dismissed_at IS NULL ORDER BY question_seq DESC LIMIT 1").get(ctx.threadId) as Row|undefined : undefined;
            if (caught) {
              commit("UPDATE items SET question=?,options=?,questions=?,recommended=?,recommend_reason=?,deadline_at=?,urgency=?,chat_asked=0,turn_id=?,notify_state=CASE WHEN ? THEN 1 ELSE notify_state END,updated_at=? WHERE id=?",text,JSON.stringify(form ? null : ask.options ?? null),form && JSON.stringify(form),ask.recommended ?? null,ask.reason ?? null,deadline,ask.urgency ?? null,turn,Number(ask.urgency==='blocking'),now,caught.id);
              commit('UPDATE turn_updates SET asked=1 WHERE thread_id=? AND turn_id=?',ctx.threadId,turn);
              onAttention(); wakeDue();
              return `${caught.id}\nReplaced the question Agent Hub caught in your reply; the user sees it once.${hint}`;
            }
            for(const old of candidates) {
              if(sending.has(ctx.threadId)) break;
              const parts:FormQuestion[]=old.questions ? JSON.parse(old.questions) : [formQuestion('q1',old.question,{options:old.options ? JSON.parse(old.options) ?? undefined : undefined,recommended:old.recommended ?? undefined,reason:old.recommend_reason ?? undefined})];
              if(parts.length+added.length>10) continue;
              const intro=parts.length>1 ? old.question.slice(0,-partsText(parts).length-2) : '';
              if(parts.length===1 && old.recommend_reason) for(const o of parts[0]!.options ?? []) if(o.value===old.recommended) o.description=`Recommended: ${old.recommend_reason}`;
              const merged=[...parts,...added].map((q,i)=>({...q,id:`q${i+1}`})), rank=(v:string|null|undefined)=>v==='blocking' ? 2 : v==='low' ? 0 : 1;
              const urgency=rank(ask.urgency)>rank(old.urgency) ? ask.urgency! : old.urgency, raised=urgency==='blocking' && old.urgency!=='blocking';
              const due=old.deadline_at===null ? deadline : deadline===null ? old.deadline_at : Math.min(old.deadline_at,deadline);
              commit("UPDATE items SET question=?,questions=?,options=NULL,recommended=NULL,recommend_reason=NULL,urgency=?,deadline_at=?,declined_at=NULL,notify_state=CASE WHEN ? OR declined_at IS NOT NULL THEN 1 ELSE notify_state END,updated_at=? WHERE id=? AND status='open'",(intro ? intro+'\n\n' : '')+partsText(merged),JSON.stringify(merged),urgency,due,Number(raised),now,old.id);
              if(raised || old.declined_at!==null) onAttention(); wakeDue();
              return `${old.id}\nMerged into your earlier question from this turn; the user answers all parts in one form.${hint}`;
            }
            commit("INSERT INTO items(id,kind,thread_id,project_id,status,question,options,questions,recommended,recommend_reason,deadline_at,urgency,notify_state,turn_id,created_at,updated_at) VALUES (?,'for_me',?,?,'open',?,?,?,?,?,?,?,?,?,?,?)",id,ctx.threadId,ctx.projectId ?? null,text,JSON.stringify(form ? null : ask.options ?? null),form && JSON.stringify(form),ask.recommended ?? null,ask.reason ?? null,deadline,ask.urgency ?? null,ask.urgency==='low' ? 0 : 1,turn,now,now);
            // Like agent_hub_report: the turn is marked here, so a reply that also ends on '?' gets no in-chat question warning even if the tool call's event is missed.
            if (turn) commit('INSERT INTO turn_updates(thread_id,turn_id,started_at,asked) VALUES (?,?,?,1) ON CONFLICT(thread_id,turn_id) DO UPDATE SET asked=1',ctx.threadId,turn,now);
            onAttention(); wakeDue();
            return id+hint;
          }
          if (method==='report') {
            if (db.prepare('SELECT 1 FROM sub_threads WHERE thread_id=?').get(ctx.threadId)) return 'This sub-thread’s final message stays in its read chat history.';
            const state=db.prepare('SELECT active_turn_id FROM threads_state WHERE thread_id=?').get(ctx.threadId) as {active_turn_id:string|null} | undefined;
            if (!state?.active_turn_id) throw new Error(NO_TURN);
            commit('INSERT INTO turn_updates(thread_id,turn_id,started_at,report) VALUES (?,?,?,1) ON CONFLICT(thread_id,turn_id) DO UPDATE SET report=1',ctx.threadId,state.active_turn_id,now);
            return 'This turn’s final message will reach the user as a report.';
          }
          if (method==='withdraw') {
            const {id,reason}=p as z.infer<typeof toolInputs.withdraw>;
            const item=db.prepare('SELECT * FROM items WHERE id=?').get(id) as Row | undefined;
            if (!item || item.thread_id!==ctx.threadId || item.kind!=='for_me') throw new Error('open question not found in calling thread; call agent_hub_list and pass an id from "Your open questions to the user" (questions you asked with agent_hub_ask in this thread). To answer an owner message, use agent_hub_resolve or your final reply instead.');
            if (item.status!=='open' || item.dismissed_at!==null) throw new Error('that question is already answered or withdrawn, so there is nothing to withdraw; call agent_hub_list to see which of your questions are still open');
            // answer_source='agent' tells a withdrawal from the owner's "Won't reply"; an owner reply still goes through afterwards.
            commit("UPDATE items SET dismissed_at=?,answer_source='agent',note=?,notify_state=0,updated_at=? WHERE id=?",now,reason,now,id);
            return 'Withdrawn.';
          }
          const params=p as {id?:string;note?:string};
          const item=(params.id ? db.prepare('SELECT * FROM items WHERE id=?').get(params.id) : db.prepare("SELECT * FROM items WHERE thread_id=? AND kind='mine' AND status='waiting' ORDER BY question_seq DESC LIMIT 1").get(ctx.threadId)) as Row | undefined;
          // The owner may mark an owed question answered before the agent's report lands; resolving it still attaches that report.
          const settledByOwner=method==='resolve' && item?.status==='answered' && item.answer_source==='user' && item.answer===null && item.dismissed_at===null;
          if (!item || item.thread_id!==ctx.threadId || item.kind!=='mine') throw new Error(params.id ? 'pending question not found in calling thread; call agent_hub_list and pass an id from its list of pending questions (ids under "Your open questions to the user" are yours: agent_hub_withdraw closes those)' : `no waiting message in this thread to ${method}; if you deferred it earlier, call agent_hub_list and pass its id`);
          if (!(['waiting','deferred'].includes(item.status) || settledByOwner)) throw new Error(`pending question not found: ${item.id} is already answered; call agent_hub_list and pass the id of a waiting or deferred question`);
          // The owner's messages one turn handles (a question and the steers added to it) are deferred and resolved together,
          // so the turn's reply is not an answer to one and an interim to another.
          const mates="(id=? OR (thread_id=? AND kind='mine' AND turn_id IS NOT NULL AND turn_id=? AND steer_seq IS NULL AND status IN ('waiting','deferred')))";
          if (method==='defer') commit(`UPDATE items SET status='deferred',note=?,wait_children=NULL,updated_at=? WHERE ${mates}`,params.note ?? null,now,item.id,ctx.threadId,item.turn_id ?? null);
          else {
            const state=db.prepare('SELECT active_turn_id FROM threads_state WHERE thread_id=?').get(ctx.threadId) as {active_turn_id:string|null};
            if (!state?.active_turn_id) throw new Error(NO_TURN);
            commit(`UPDATE items SET resolve_turn_id=?,candidate=NULL,candidate_seq=NULL,updated_at=? WHERE ${mates}`,state.active_turn_id,now,item.id,ctx.threadId,item.turn_id ?? null);
          }
          return item.id as string;
        });
      },
    });
  }
  bb.agents.contributeInstructions(() => INSTRUCTIONS);
  registerCli(bb,{config,list,markRead,db,migrationStatus:()=>migrationStatus(bb,db,migrationError),status:(threadId?:string)=>{
    if (threadId) {const row=db.prepare('SELECT last_seq AS lastSeq,last_error AS lastError FROM threads_state WHERE thread_id=?').get(threadId) as {lastSeq:number;lastError:string|null}|undefined; return {threadId,tracked:!!row,archived:!!db.prepare('SELECT 1 FROM archived_threads WHERE thread_id=?').get(threadId),...row,items:(db.prepare('SELECT count(*) AS n FROM items WHERE thread_id=?').get(threadId) as {n:number}).n};}
    const n=(sql:string)=>(db.prepare(sql).get() as {n:number}).n, archived=n('SELECT count(*) AS n FROM threads_state WHERE thread_id IN (SELECT thread_id FROM archived_threads)');
    // Errors are capped so the output stays small; --thread shows one in full.
    return {retention:migrationPending ? null : (db.prepare('SELECT completed_at AS completedAt,cutoff,deleted FROM retention_status WHERE id=1').get() ?? null),counts:counts(),threads:{active:n('SELECT count(*) AS n FROM threads_state')-archived,archived},errors:{total:n('SELECT count(*) AS n FROM threads_state WHERE last_error IS NOT NULL'),latest:(db.prepare('SELECT thread_id AS threadId,substr(last_error,1,200) AS error FROM threads_state WHERE last_error IS NOT NULL ORDER BY rowid DESC LIMIT 10').all())}};
  }});
  // The event payload avoids a metadata lookup for both contacts and sub-sessions.
  if (!migrationPending) bb.events.on('experimental_thread.events',({thread})=>driver.schedule(thread.id,thread).catch(e=>bb.log.warn(`Agent Hub ingest: ${String(e)}`)));
  let autoMergeQueue = true;
  const autoMerger = createAutoMerger(bb, () => autoMergeQueue);
  // bb pushes no queue changes to plugin apps; a per-thread stamp lets an open chat re-read its queue as soon as a row
  // is queued, dispatched or deleted anywhere (bb's chat, an agent's thread tell, a script).
  for (const name of ['message.queued','message.dispatched','message.cancelled'] as const) bb.events.on(name,({entry}) => {
    const {id, threadId} = entry;
    if (name === 'message.queued') {
      void autoMerger.schedule(threadId);
    } else {
      const at = Date.now();
      if (!migrationPending && settleQueueLinks(threadId,id,name === 'message.dispatched' ? 'dispatched' : 'cancelled',at)) {
        invalidate();
        if (name === 'message.cancelled') wakeDue();
      }
      for (const [thread, outcomes] of queueOutcomes) {
        if (at - outcomes.at(-1)!.at >= QUEUE_OUTCOME_MS) queueOutcomes.delete(thread);
      }
      const kind = name === 'message.dispatched' ? 'dispatched' : 'cancelled';
      const text = kind === 'dispatched' && landsInChat(entry) ? visibleQueueText(entry) : '';
      const recent = (queueOutcomes.get(threadId) ?? []).filter(outcome => outcome.id !== id && at - outcome.at < QUEUE_OUTCOME_MS);
      queueOutcomes.set(threadId, [...recent.slice(-63), {id,kind,at,...(text.trim() ? {owner:{createdAt:entry.createdAt,text}} : {})}]);
      sendOutcomes.get(threadId)?.set(id,{id,kind,at});
    }
    queueStamps.set(threadId, (queueStamps.get(threadId) ?? 0) + 1);
    bb.rpc.experimental_invalidate([QUEUE_TAG]);
  });
  bb.events.on('thread.deleted',({thread})=>{queueOutcomes.delete(thread.id); queueStamps.delete(thread.id); autoMerger.clear(thread.id); return driver.deleteThread(thread.id);});
  // Adopting or releasing a thread sends no thread events, so its contact row would wait for the thread's next turn.
  if (!migrationPending) bb.events.on('experimental_thread.parentChanged',({thread})=>driver.schedule(thread.id,thread).then(invalidate,e=>bb.log.warn(`Agent Hub ingest: ${String(e)}`)));
  // A new thread's first events can wait (e.g. behind bb's concurrency limit); tracking it now lists it as a contact at once.
  if (!migrationPending) bb.events.on('thread.created',({thread})=>{if (!thread.parentThreadId && thread.visibility!=='hidden' && !thread.archivedAt) driver.schedule(thread.id,thread).then(invalidateRecipients,e=>bb.log.warn(`Agent Hub ingest: ${String(e)}`));});
  const hasItems = (id: string) => !!db.prepare('SELECT 1 FROM items WHERE thread_id=? LIMIT 1').get(id);
  bb.events.on('thread.archived',({thread})=>{db.prepare('INSERT OR IGNORE INTO archived_threads VALUES (?)').run(thread.id); if (hasItems(thread.id)) invalidate();});
  bb.events.on('thread.unarchived',({thread})=>{db.prepare('DELETE FROM archived_threads WHERE thread_id=?').run(thread.id); if (hasItems(thread.id)) invalidate();});
  bb.events.on('turn.failed',event=>{
    if (!event.inputAccepted && failRequest(db,event.threadId,event.requestId,Date.now(),true,true)) {invalidate(); onAttention();}
  });
  notifier.settings.onChange(next=>{reminderSettingsChanged=true;remindHours=next.remindHours;autoMergeQueue=next.autoMergeQueue;wakeDue();});
  void notifier.settings.get().then(next=>{autoMergeQueue=next.autoMergeQueue;if(reminderSettingsChanged) return;remindHours=next.remindHours;wakeDue();}).catch(e=>bb.log.warn(`Agent Hub reminders: ${String(e)}`));
  wakeDue();
  if (!migrationPending && linkedQueueRows().length) armLinkSweep();
  const startup = (migrationPending ? Promise.resolve() : driver.reconcile()).catch(e=>bb.log.warn(`Agent Hub discovery: ${String(e)}`));
  bb.onDispose(async()=>{disposed=true; projectCache=undefined; threadCache.clear(); if (wakeTimer) clearTimeout(wakeTimer); if (sweepTimer) clearTimeout(sweepTimer); sweepAbort?.abort(new Error('Agent Hub is shutting down')); await activeSweep; await retention.dispose(); await autoMerger.dispose(); await driver.dispose(); await startup; await notifier.dispose(); invOff=true; if (invTimer) clearTimeout(invTimer); if (recTimer) clearTimeout(recTimer);});
}
