import { configGet, configSet } from './config';
import { preferencesSchema, preferencesPatch, PREFERENCES_TAG } from './preferences';
import { defineRpcContract, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
export const NOTIFICATIONS_CHANNEL = 'agent-hub:notifications';
export const desktopNotificationSchema = z.object({id:z.string(),title:z.string(),body:z.string(),threadId:z.string().optional()});
export const YOUR_CALL = 'Your call';
// Thread-less notices live on this id; it is never a real thread, so nothing may look it up, ingest it or link to it.
export const NOTICE_THREAD = 'thr_notice_inbox';
export const NOTICE_MAX_BYTES = 1024 * 1024;
export const ITEMS_TAG = 'answers:items', COUNTS_TAG = 'answers:counts', POOLS_TAG = 'answers:pools', QUEUE_TAG = 'answers:queue', RECIPIENTS_TAG = 'answers:recipients', RECIPIENTS_THROTTLE_MS = 3000, CONTEXT_TAG = 'answers:context';
export const idSchema = z.string().regex(/^ans_[A-Za-z0-9_-]+$/);
const threadId = z.string().min(1).max(200), time = z.number().int().nonnegative();
export const QUEUE_HANDOFF_MS = 20_000;
export const QUEUE_OUTCOME_MS = 120_000;
const queueOutcomeSchema = z.object({
  id: z.string(), kind: z.enum(['dispatched','cancelled']), at: time,
  owner: z.object({ createdAt: time, text: z.string() }).optional(),
});
export type QueueOutcome = z.infer<typeof queueOutcomeSchema>;
// A queued Slots request: whose it is, where it waits and its place in that queue.
const queuedRequestSchema = z.object({ threadId, pool: z.string(), createdAt: z.number(), machine: z.string(), place: z.number().int().positive() });
export type QueuedRequest = z.infer<typeof queuedRequestSchema>;
export const itemAttachmentSchema = z.object({ type:z.enum(['localImage','localFile']), path:z.string(), name:z.string().optional(), mimeType:z.string().optional(), sizeBytes:z.number().optional(), hostId:z.string().optional(), sourceProjectId:z.string().optional() });
// A question the owner answers in bb's question form: one prompt, or one part of a composite question.
export const formQuestionSchema = z.object({ id: z.string(), prompt: z.string(), shortLabel: z.string().optional(), options: z.array(z.object({ value: z.string(), label: z.string(), description: z.string().optional() })).optional(), multiSelect: z.boolean(), allowFreeText: z.boolean(), required: z.boolean() });
export type FormQuestion = z.infer<typeof formQuestionSchema>;
// An action a plugin attaches to its notice. Agent Hub calls it back on the plugin that sent the notice; `done` is Done's own id.
const noticeActionInput = z.discriminatedUnion('kind',[z.object({kind:z.literal('thread'),label:z.string().trim().min(1).max(40)}).strict(),z.object({kind:z.literal('text'),label:z.string().trim().min(1).max(40)}).strict()]);
export const noticeActionSchema = z.object({id:z.string().regex(/^[a-z][a-z0-9-]{0,39}$/).refine(id=>id!=='done',{message:'the action id done is reserved for Done'}),label:z.string().trim().min(1).max(40),method:z.string().min(1).max(200),input:noticeActionInput.optional()}).strict();
export type NoticeAction = z.infer<typeof noticeActionSchema>;
export const noticeActionsSchema = z.array(noticeActionSchema).max(3).refine(list=>new Set(list.map(a=>a.id)).size===list.length,{message:'notice action ids must be unique'});
// What the plugin's callback returns: ok:false is a definitive refusal; a throw leaves the outcome unknown.
export const noticeCallbackOutput = z.object({ok:z.boolean(),message:z.string().optional()});
export const itemSchema = z.object({ id: idSchema, kind: z.enum(['mine','for_me','saved','update']), threadId, projectId: z.string().nullable(), threadTitle: z.string().nullable(), projectName: z.string().nullable(), status: z.enum(['waiting','deferred','answered','open','replied','saved']), question: z.string(), attachments:z.array(itemAttachmentSchema).default([]), questionSeq: time.nullable(), requestId: z.string().nullable(), turnId: z.string().nullable(), candidate: z.string().nullable(), candidateSeq: time.nullable(), interim: z.string().nullable(), interimSeq: time.nullable(), answer: z.string().nullable(), answerSeq: time.nullable(), answerSource: z.enum(['turn','agent','user']).nullable(), resolveTurnId: z.string().nullable(), note: z.string().nullable(), snoozedUntil:time.nullable(),failedAt:time.nullable(),failureReason:z.string().nullable().default(null),failureTitle:z.string().optional(),interruptedAt:time.nullable().default(null),likelyInterim:z.boolean(),options:z.array(z.string()).nullable(),questions:z.array(formQuestionSchema).nullable().default(null),recommended:z.string().nullable().default(null),recommendReason:z.string().nullable().default(null),deadlineAt:time.nullable().default(null),urgency:z.enum(['blocking','normal','low']).nullable().default(null),taskKey:z.string().nullable(),trigger:z.object({kind:z.enum(['system','agent','plugin','other']),sourceId:z.string().nullable(),sourceTitle:z.string().nullable().default(null)}).nullable().default(null),answeredAt:time.nullable().default(null),ownerAnswerQueueId:z.string().nullable().default(null),notice:z.object({source:z.string(),managerThreadId:z.string().nullable(),bytes:time,truncated:z.boolean(),actions:z.array(noticeActionSchema.omit({method:true})).default([]),pending:z.object({action:z.string(),at:time,unknown:z.boolean()}).nullable().default(null),settledAt:time.nullable().default(null),settledBy:z.string().nullable().default(null)}).nullable().default(null),asks:z.boolean().default(false), chatAsked:z.boolean().default(false),readAt: time.nullable(), pinned: z.boolean(), dismissedAt: time.nullable(), declinedAt: time.nullable().default(null), threadDeleted: z.boolean(), createdAt: time, updatedAt: time });
export type ItemAttachment = z.infer<typeof itemAttachmentSchema>;
export const viewSchema = z.enum(['unread','waiting','for_me','pinned','saved','all']);
export const poolIdSchema = z.string().regex(/^pool_[A-Za-z0-9_-]+$/);
const quote = z.string().min(1).max(20000, 'Quote exceeds 20,000 characters');
// Pool entries may be free messages without a quote.
const poolQuote = z.string().max(20000, 'Quote exceeds 20,000 characters');
// Files uploaded through projects.attachments.upload, sent as threads.send localFile/localImage inputs.
export const attachmentSchema = z.object({type:z.enum(['localFile','localImage']),path:z.string().min(1).max(4096),name:z.string().min(1).max(512),mimeType:z.string().max(255).optional(),sizeBytes:z.number().int().nonnegative().optional(),sourceProjectId:z.string().min(1).max(200).optional()}).strict();
const attachments = z.array(attachmentSchema).max(10, 'At most 10 attachments');
// How a reply leaves, mirroring bb's send menu: queue (default), steer the running turn, hold as a draft, or send later.
export const sendOptionsSchema = z.object({mode:z.enum(['queue','steer','draft']),sendAt:z.number().int().positive().optional()}).strict();
export const poolEntrySchema = z.object({id:poolIdSchema,threadId,quote:poolQuote,quoteSeq:time.nullable(),itemId:idSchema.nullable(),note:z.string().max(8000),attachments:z.array(attachmentSchema),revision:time,createdAt:time,updatedAt:time});
// An inline-vis page as the built-in inline-vis plugin prepares it (see inlinePreview in server.ts).
export const inlinePreviewSchema = z.discriminatedUnion('kind',[
  z.object({kind:z.literal('html'),url:z.string(),content:z.string()}),
  z.object({kind:z.literal('markdown'),content:z.string(),rootPath:z.string(),target:z.union([z.object({kind:z.literal('workspace'),environmentId:z.string(),path:z.string()}),z.object({kind:z.literal('thread-storage'),threadId:z.string(),path:z.string()})])}),
  z.object({kind:z.literal('not-found')}), z.object({kind:z.literal('error'),message:z.string()})]);
export type InlinePreview = z.infer<typeof inlinePreviewSchema>;
export const recipientSchema = z.object({threadId,threadTitle:z.string().nullable(),projectId:z.string().nullable(),projectName:z.string().nullable(),unread:time,questions:time.default(0),lastAt:time,preview:z.string(),slackQuestionId:z.string().optional()});

/** The request id in a message of the Slack plugin, or in the brief it starts its own session with through Spawn Gate. */
export function slackQuestionId(pluginId: string | null | undefined, text: string) {
 if (pluginId !== 'slack' && pluginId !== 'spawn-gate') return null;
 return /^\[slack-question ([\w-]+)\]/.exec(text.replace(/^\[bb message from [^\]]*\]\s*/, ''))?.[1] ?? null;
}
export const poolSchema = z.object({threadId,threadTitle:z.string().nullable(),projectId:z.string().nullable(),entries:z.array(poolEntrySchema)});
const bulkRead=z.object({ok:z.literal(true),batch:z.string().nullable(),count:time});
const costSchema=z.object({usd:z.number().nullable(),tokens:z.object({freshIn:z.number(),cacheRead:z.number(),cacheWrite:z.number(),output:z.number()}),estimated:z.boolean(),partial:z.boolean()});
export type Cost=z.infer<typeof costSchema>;
export const tokenomosSum=z.object({cost:costSchema,models:z.array(z.object({provider:z.string(),model:z.string(),cost:costSchema,calls:z.number()})).optional()}).passthrough();
export const tokenomosThreads=z.object({priceVersion:z.string(),threads:z.array(z.object({threadId:z.string(),own:costSchema,total:costSchema,descendantCount:z.number(),updatedAt:z.number()}))});
type SendInput = Parameters<BbPluginApi['sdk']['threads']['send']>[0]['input'];
const inputVisibility = z.literal('agent-only').optional();
const sendPartShape = z.discriminatedUnion('type', [
 z.object({type:z.literal('text'),text:z.string(),visibility:inputVisibility,mentions:z.array(z.object({
  start:z.number(),end:z.number(),resource:z.object({kind:z.enum(['thread','project','section','path','command','plugin','attachment']),label:z.string()}),
 })).optional()}),
 z.object({type:z.literal('image'),url:z.string(),visibility:inputVisibility}),
 z.object({type:z.literal('localImage'),path:z.string(),hostId:z.string().optional(),sourceProjectId:z.string().optional(),visibility:inputVisibility}),
 z.object({type:z.literal('localFile'),path:z.string(),name:z.string().optional(),mimeType:z.string().optional(),sizeBytes:z.number().optional(),hostId:z.string().optional(),sourceProjectId:z.string().optional(),visibility:inputVisibility}),
]);
// Keep core's mention resources intact. The SDK endpoint validates each resource's fields.
const sendChatInput = z.object({
 threadId,
 input:z.array(z.custom<SendInput[number]>(part=>sendPartShape.safeParse(part).success)).min(1),
 ...sendOptionsSchema.shape,
 model:z.string().optional(),
 reasoningLevel:z.string().optional(),
 serviceTier:z.string().optional(),
 permissionMode:z.enum(['accept-edits','auto','full']).optional(),
}).strict();
export const inputs = {
 sendChat:sendChatInput,
 ownMessages:z.object({threadId}).strict(),
 owed:z.object({threadId}).strict(), settleOwed:z.object({id:idSchema,action:z.enum(['answered','dismissed'])}).strict(),
 undoRead:z.object({batch:z.string().min(1)}).strict(),
 keepWaiting:z.object({id:idSchema}).strict(), setInterim:z.object({id:idSchema,value:z.boolean()}).strict(),
 snooze:z.object({id:idSchema,until:time.nullable()}).strict(), retryTurn:z.object({id:idSchema}).strict(),
 workBoardProjects:z.object({}).strict(),threadCost:z.object({threadId}).strict(),threadCostDetails:z.object({threadId,today:time,week:time}).strict(),setPreferences:z.object({groupByProject:z.boolean().optional(),projectOrder:z.string().max(4000).optional()}).strict(),createTask:z.object({id:idSchema,projectId:z.string().min(1).max(200)}).strict(),
 inlinePreview:z.object({threadId,file:z.string().min(1).max(1000),source:z.enum(['workspace','thread-storage']).default('workspace')}).strict(),
 recipients:z.object({selected:threadId.optional(),pinned:z.array(threadId).max(10000).optional()}).strict(), markThreadRead:z.object({threadId}).strict(), markThreadsRead:z.object({threadIds:z.array(threadId).min(1).max(10000)}).strict(), queueStamp:z.object({threadId}).strict(), queueRowLinks:z.object({threadId,ids:z.array(z.string().min(1).max(200)).max(500),itemIds:z.array(idSchema).max(500).default([])}).strict(), contextStamp:z.object({threadId}).strict(), logClientError:z.object({where:z.string().max(100),message:z.string().max(2000),stack:z.string().max(8000).optional()}).strict(),
 notice:z.object({source:z.string().min(1).max(200),tickId:z.string().min(1).max(500),projectId:z.string().min(1).max(200),threadId:threadId.optional(),title:z.string().trim().min(1).max(200),markdown:z.string().min(1).refine(text=>text.length<=NOTICE_MAX_BYTES && new TextEncoder().encode(text).length<=NOTICE_MAX_BYTES,{message:'markdown exceeds 1 MiB'}),actions:z.unknown().optional()}),noticeBody:z.object({id:idSchema}).strict(),
 noticeAction:z.object({id:idSchema,action:z.string().min(1).max(40),value:z.string().max(4000).optional()}).strict(),noticeDone:z.object({id:idSchema,force:z.literal(true).optional()}).strict(),
 pools:z.object({}).strict(), poolAdd:z.object({threadId,quote:poolQuote,quoteSeq:time.optional(),itemId:idSchema.optional(),note:z.string().max(8000).optional(),attachments:attachments.optional()}).strict(),
 poolUpdate:z.object({id:poolIdSchema,note:z.string().max(8000),attachments:attachments.optional(),revision:time}).strict(), poolRemove:z.object({id:poolIdSchema}).strict(),
 poolSend:z.object({threadId,ids:z.array(poolIdSchema).min(1).optional(),send:sendOptionsSchema.optional()}).strict(), quoteReply:z.object({threadId,quote,text:z.string().max(8000),itemId:idSchema.optional(),attachments:attachments.optional(),send:sendOptionsSchema.optional()}).strict(),
 list: z.object({answerable:z.boolean().optional(),anchor:z.union([idSchema,time]).optional(),after:z.string().regex(/^\d+\|ans_[A-Za-z0-9_-]+$/).optional(),view: viewSchema, threadId: threadId.optional(), projectId: z.string().min(1).max(200).optional(), query: z.string().max(4000).optional(), cursor: z.string().regex(/^\d+\|ans_[A-Za-z0-9_-]+$/).optional(), order: z.enum(['created','activity']).optional(), limit: z.number().int().min(1).max(50).optional(), notices: z.literal(true).optional(), unsettled: z.literal(true).optional()}).strict(), counts: z.object({}).strict(),
 markRead: z.union([z.object({ids: z.array(idSchema).min(1).max(1000)}).strict(), z.object({all:z.literal(true), threadId:threadId.optional()}).strict()]),
 setPinned: z.object({id:idSchema,pinned:z.boolean()}).strict(), setDismissed: z.object({id:idSchema,dismissed:z.boolean()}).strict(),
 reply: z.object({id:idSchema,text:z.string().trim().max(8000),attachments:attachments.optional(),send:sendOptionsSchema.optional()}).strict().refine(p=>p.text || p.attachments?.length,{message:'Write a reply or attach a file',path:['text']}), save: z.object({threadId,seq:time,role:z.string().min(1).max(100),text:z.string().trim().min(1).max(20000)}).strict(),
};
const ok=z.object({ok:z.literal(true)});
export const rpcContract=defineRpcContract({
 'pushLanding':{input:z.object({threadId:z.string().min(1).max(200),redirected:z.boolean(),reason:z.enum(['cold-start','regained-attention','no-input-navigation','user-input','new-thread','message-link','chat-mode-bb'])}).strict(),output:z.object({ok:z.literal(true)})},
 'notifier.beat':{input:z.object({clientId:z.string().min(1).max(200),canNotify:z.boolean()}).strict(),output:z.object({ok:z.literal(true)})},
 'config.get':{input:configGet,output:z.unknown()},
 'config.set':{input:configSet,output:z.unknown()},
 getPreferences:{tags:()=>[PREFERENCES_TAG],input:z.object({}).strict(),output:preferencesSchema},
 updatePreferences:{input:preferencesPatch,output:preferencesSchema},
 ownMessages:{input:inputs.ownMessages,output:z.object({messages:z.array(z.object({seq:time,answer:z.boolean()}))})},
 owed:{tags:()=>[ITEMS_TAG],input:inputs.owed,output:z.object({items:z.array(z.object({id:idSchema,question:z.string(),createdAt:time,interim:z.boolean()}))})},
 settleOwed:{input:inputs.settleOwed,output:ok},
 undoRead:{input:inputs.undoRead,output:z.object({ok:z.literal(true),count:time})},
 keepWaiting:{input:inputs.keepWaiting,output:ok},setInterim:{input:inputs.setInterim,output:ok},
 snooze:{input:inputs.snooze,output:ok},retryTurn:{input:inputs.retryTurn,output:ok},
 setPreferences:{input:inputs.setPreferences,output:z.object({ok:z.literal(true)})},
 slotQueue:{input:z.object({}).strict(),output:z.object({at:z.number().optional(),queued:z.array(queuedRequestSchema)})},
 threadCost:{input:inputs.threadCost,output:z.object({available:z.boolean(),own:costSchema.nullable(),total:costSchema.nullable(),descendantCount:z.number()})},
 threadCostDetails:{input:inputs.threadCostDetails,output:z.object({available:z.boolean(),today:costSchema.nullable(),week:costSchema.nullable(),models:z.array(z.object({provider:z.string(),model:z.string(),cost:costSchema,calls:z.number()}))})},
 workBoardProjects:{input:inputs.workBoardProjects,output:z.object({available:z.boolean(),projects:z.array(z.object({id:z.string(),name:z.string(),prefix:z.string()}))})},
 createTask:{input:inputs.createTask,output:z.object({key:z.string()})},
 inlinePreview:{input:inputs.inlinePreview,output:inlinePreviewSchema},
 recipients:{tags:()=>[RECIPIENTS_TAG],input:inputs.recipients,output:z.object({recipients:z.array(recipientSchema),asking:z.array(threadId).default([]),openQuestions:z.record(threadId,z.number().int()).default({}),readableMessages:z.record(threadId,z.number().int()),subUnread:z.record(threadId,z.number().int()).default({}),pinned:z.array(recipientSchema).default([])})},
 markThreadRead:{input:inputs.markThreadRead,output:bulkRead}, markThreadsRead:{input:inputs.markThreadsRead,output:bulkRead}, queueStamp:{tags:()=>[QUEUE_TAG],input:inputs.queueStamp,output:z.object({stamp:z.number(),outcomes:z.array(queueOutcomeSchema).default([])})}, queueRowLinks:{tags:()=>[ITEMS_TAG,QUEUE_TAG],input:inputs.queueRowLinks,output:z.object({linked:z.array(z.string()),replying:z.boolean(),items:z.array(z.object({id:idSchema,status:z.enum(['waiting','deferred','answered','open','replied','saved']),answeredAt:time.nullable(),ownerAnswerQueueId:z.string().nullable()})).default([])})}, contextStamp:{tags:()=>[CONTEXT_TAG],input:inputs.contextStamp,output:z.object({stamp:z.number(),compactedAt:z.number().nullable().default(null)})}, logClientError:{input:inputs.logClientError,output:z.object({ok:z.literal(true)})}, pools:{tags:()=>[POOLS_TAG],input:inputs.pools,output:z.object({pools:z.array(poolSchema)})},
 poolAdd:{input:inputs.poolAdd,output:z.object({id:poolIdSchema})}, poolUpdate:{input:inputs.poolUpdate,output:z.object({revision:time})}, poolRemove:{input:inputs.poolRemove,output:ok},
 sendChat:{input:inputs.sendChat,output:z.object({ok:z.literal(true),delivery:z.enum(['sent','queued'])})},
 poolSend:{input:inputs.poolSend,output:z.object({delivery:z.enum(['sent','queued']),sent:time,keptEdited:time})}, quoteReply:{input:inputs.quoteReply,output:z.object({delivery:z.enum(['sent','queued'])})},
 list:{tags:()=>[ITEMS_TAG],input:inputs.list,output:z.object({items:z.array(itemSchema),nextCursor:z.string().nullable(),newerCursor:z.string().nullable().optional()})}, counts:{tags:()=>[COUNTS_TAG],input:inputs.counts,output:z.object({unread:time,waiting:time,forMe:time,inbox:time})},
 markRead:{input:inputs.markRead,output:z.union([bulkRead,ok])},setPinned:{input:inputs.setPinned,output:ok},setDismissed:{input:inputs.setDismissed,output:ok}, reply:{input:inputs.reply,output:z.object({delivery:z.enum(['sent','queued'])})},save:{input:inputs.save,output:z.object({id:idSchema,created:z.boolean()})},
 notice:{input:inputs.notice,output:z.object({id:idSchema,created:z.boolean()})},noticeBody:{tags:()=>[ITEMS_TAG],input:inputs.noticeBody,output:z.object({markdown:z.string()})},
 noticeAction:{input:inputs.noticeAction,output:z.object({message:z.string().nullable()})},noticeDone:{input:inputs.noticeDone,output:ok},
});
export type Item=z.infer<typeof itemSchema>;
export type View=z.infer<typeof viewSchema>;
export type AgentHubRpcContract=typeof rpcContract;

export type ListInput = z.infer<typeof inputs.list>;
export type Counts = { unread: number; waiting: number; forMe: number; inbox: number };
export type ListResult = { items: Item[]; nextCursor: string | null; newerCursor?: string | null };

export type PoolEntry = z.infer<typeof poolEntrySchema>;
export type Recipient = z.infer<typeof recipientSchema>;
export type Pool = z.infer<typeof poolSchema>;
export type Attachment = z.infer<typeof attachmentSchema>;
export type SendOptions = z.infer<typeof sendOptionsSchema>;
export type RecipientsResult = { recipients: Recipient[] };
export type PoolsResult = { pools: Pool[] };
export type PoolSendResult = { delivery: 'sent' | 'queued'; sent: number; keptEdited: number };

export function answerText(questions: readonly FormQuestion[], answers: Record<string,{selected:string[];freeText?:string}>) {
 const value=(q:FormQuestion)=>{const a=answers[q.id], picks=a ? [...a.selected.map(v=>v===YOUR_CALL ? 'Your call (decide yourself)' : q.options?.find(o=>o.value===v)?.label ?? v),...(a.freeText ? [a.freeText] : [])] : []; return picks.length ? picks.join('; ') : 'Skipped';};
 return questions.length===1 ? value(questions[0]!) : questions.map((q,i)=>`${i+1}. ${q.shortLabel ?? q.prompt} — ${value(q)}`).join('\n');
}

export function defaultAnswer(item:{questions:FormQuestion[]|null;recommended:string|null}) {
 return item.questions ? answerText(item.questions,Object.fromEntries(item.questions.map(q=>[q.id,{selected:[q.options?.find(o=>o.description?.startsWith('Recommended'))?.value ?? YOUR_CALL]}]))) : item.recommended ?? 'Your call (decide yourself)';
}
