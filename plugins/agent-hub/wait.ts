import type { useSdk } from '@get-bb/plugin-sdk/app';
import type { Row } from './activity';
import type { QueuedRequest } from './contract';

/** A wait shows once it has lasted this long; most slots are granted at once and the row must not blink. */
export const WAIT_SHOWN_MS = 10_000;
export type Wait = { reason: 'slot' | 'model' | 'approval'; since: number; title: string; detail: string };
export type Interaction = Awaited<ReturnType<ReturnType<typeof useSdk>['threads']['interactions']['list']>>[number];
export type WaitInput = { threadId: string; providerId?: string; events: Row[]; queued: QueuedRequest[]; queuedAt?: number; interactions: Interaction[] };

export function interactionTitle(row: Interaction) {
  const payload = row.payload;
  if (payload.kind === 'user_question') return payload.questions[0]?.prompt ?? 'User answer requested';
  if (payload.kind !== 'approval') return payload.title;
  if (payload.reason) return payload.reason;
  const subject = payload.subject;
  return subject.kind === 'command' ? subject.command : subject.kind === 'file_change' ? 'File changes pending approval' : subject.kind === 'plan' ? 'Plan ready for review' : subject.kind === 'permission_grant' ? subject.toolName ?? 'Permission requested' : 'Approval requested';
}

// What the approval UI grants (see PendingInteractions): bb's approvals and Codex's tool and Computer Use ones.
function approvalOf(rows: Interaction[]): Wait | undefined {
  for (const row of rows) {
    if (row.status !== 'pending') continue;
    const payload = row.payload, wait = (detail: string): Wait => ({ reason: 'approval', since: row.createdAt, title: 'Needs your approval', detail });
    if (payload.kind === 'approval') return wait(interactionTitle(row));
    if (payload.kind === 'provider-codex/mcp-elicitation') {
      const data = ('data' in payload ? payload.data : null) as { kind?: string; message?: string; toolName?: string } | null;
      if (data?.kind === 'tool_approval' || data?.kind === 'computer_use') return wait(data.message || data.toolName || payload.title);
    }
  }
}

// The open turn's started items that have not completed, leaving a subagent's own items out.
function openItems(events: Row[]) {
  const done = new Set<string>(), open: { item: NonNullable<NonNullable<Row['data']>['item']>; at: number }[] = [];
  for (const event of events) {
    const item = event.data?.item;
    if (event.data?.parentToolCallId || item?.parentToolCallId) continue;
    if (event.type === 'turn/completed' || event.type === 'turn/started') break;
    if (event.type === 'item/completed' && item?.id) done.add(item.id);
    else if (event.type === 'item/started' && item && event.createdAt !== undefined && !(item.id && done.has(item.id))) open.push({ item, at: event.createdAt });
  }
  return open;
}

// The titles provider-local-models gives its two waits (shim.ts): for a Slots lease, then for the model's first token.
const LEASE = /^Waiting for a Slots .*lease/, MODEL = /^Waiting for (.+?)(?:: .*?(\d+)%)?$/;
const SLOT_COMMAND = /slots-run|\bbb\s+slots\s+(?:acquire|request)\b/;
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;

function itemWait({ threadId, providerId, events, queued }: WaitInput): Wait | undefined {
  const mine = queued.filter(request => request.threadId === threadId).sort((a, b) => a.createdAt - b.createdAt);
  for (const { item, at } of openItems(events)) {
    const title = item.type === 'toolCall' ? item.presentation?.title : undefined, lease = !!title && LEASE.test(title);
    const model = providerId === 'local-models' && title && !lease ? MODEL.exec(title) : null;
    if (model) return { reason: 'model', since: at, title: 'Loading the model', detail: model[2] ? `${model[1]} · ${model[2]}%` : model[1]! };
    // A queued request alone is not a wait: it may belong to a background run while another command is in the foreground.
    const request = lease ? mine.find(r => r.pool === 'local-model')
      : (item.type === 'commandExecution' && SLOT_COMMAND.test(item.command ?? '')) || item.tool?.includes('local_models_ask') ? mine.find(r => r.createdAt >= at) : undefined;
    if (request) return { reason: 'slot', since: request.createdAt, title: 'Waiting for a free slot', detail: `${request.machine} · ${ordinal(request.place)} in line` };
  }
}

/** What a session waits for, if anything, once the wait is long enough to show. */
export function waitOf(input: WaitInput, now: number): Wait | undefined {
  const wait = approvalOf(input.interactions) ?? itemWait(input);
  // A queue place is as old as Slots' sample of it, not as the reply that brought it: it may have been granted in transit.
  return wait && (wait.reason === 'slot' ? input.queuedAt ?? now : now) - wait.since >= WAIT_SHOWN_MS ? wait : undefined;
}
