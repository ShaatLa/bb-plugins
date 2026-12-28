import { defineRpcContract } from '@get-bb/plugin-sdk';
import { experimental_Icon as Icon, experimental_useRpcQuery as useQuery, UrlLink } from '@get-bb/plugin-sdk/app';
import { z } from 'zod';
import { slackQuestionId } from './contract';

export { slackQuestionId };

// The Slack plugin's message to a session is one `[slack-question <id>]` line; what people wrote stays in that plugin.
// Their text is read only here, by the page, and drawn as plain text: it never reaches Agent Hub's server or its agent tools.
export const slackContract = defineRpcContract({
  'messages.get': {
    input: z.object({ id: z.string() }),
    output: z.object({
      messages: z.array(z.object({
        channel: z.object({ name: z.string(), private: z.boolean().nullable() }),
        author: z.string(), text: z.string(), at: z.number(), url: z.string(), outcome: z.string(),
        reply: z.object({ text: z.string(), at: z.number() }).nullable(), card: z.string().nullable(),
      })),
      waiting: z.number(),
    }),
    tags: () => ['messages'],
  },
});

function useSlackMessages(id: string) {
  const { data, error } = useQuery({ pluginId: 'slack', contract: slackContract, method: 'messages.get', input: { id } });
  // A failed refresh keeps what was read; an unknown id reads as no messages.
  return { messages: data?.messages, waiting: data?.waiting ?? 0, unavailable: data ? !data.messages.length : !!error };
}

type Message = NonNullable<ReturnType<typeof useSlackMessages>['messages']>[number];

function Channel({ channel }: { channel: Message['channel'] }) {
  if (!channel.name) return null;
  return channel.private ? <><span role="img" aria-label="Private channel" className="mr-0.5 inline-block align-[-2px]"><Icon name="Lock" aria-hidden className="size-3" /></span>{channel.name}</> : <>#{channel.name}</>;
}

/** The channel after "Message from Slack". */
export function SlackChannel({ id }: { id: string }) {
  const channel = useSlackMessages(id).messages?.[0]?.channel;
  return channel?.name ? <span className="ml-1.5 min-w-0 truncate text-muted-foreground"><Channel channel={channel} /></span> : null;
}

const Time = ({ at }: { at: number }) => <time className="shrink-0 text-xs text-muted-foreground" dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString()}>{new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>;

const outcomes: Record<string, string> = { waiting: 'Waiting', working: 'Answering…', answered: 'Answered', created: 'Task created', skipped: 'Skipped', failed: 'Failed: no answer in 10 minutes', cancelled: 'Canceled' };
const plain = 'whitespace-pre-wrap [overflow-wrap:anywhere]';
const link = 'underline underline-offset-2';
const block = 'ml-3 mr-2 sm:ml-8 border-l-2 border-border-seam pl-3 text-sm';

/** Every message of one request: who wrote what, the bot's reply, how it ended and where it is. */
export function SlackMessages({ id }: { id: string }) {
  const { messages, unavailable } = useSlackMessages(id);
  if (unavailable || !messages) return <p className={`${block} text-muted-foreground`}>{unavailable ? 'Slack messages are unavailable.' : 'Loading Slack messages…'}</p>;
  return <ol data-slack-messages className={`${block} grid gap-2.5 text-foreground`}>{messages.map((message, index) => <li key={index} className="min-w-0">
    <div className="flex min-w-0 items-baseline gap-2">{message.author && <span className="min-w-0 truncate font-medium">{message.author}</span>}<Time at={message.at} /></div>
    <p className={plain}>{message.text}</p>
    {message.reply && <div className="mb-0.5 mt-1.5 rounded-lg border border-border-seam bg-surface-recessed px-2.5 py-1.5">
      <div className="flex items-baseline gap-2 text-xs text-muted-foreground">Bot reply <Time at={message.reply.at} /></div>
      <p className={plain}>{message.reply.text}</p>
    </div>}
    <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
      <span className={message.outcome === 'failed' ? 'text-destructive' : undefined}>{message.outcome === 'offered' ? `Task offered, waiting for ${message.author || 'the author'}` : outcomes[message.outcome] ?? message.outcome}</span>
      {message.card && <><span aria-hidden>·</span><UrlLink className={link} href={`/plugins/work-board/work-board/task/${encodeURIComponent(message.card)}`}>{message.card}</UrlLink></>}
      {message.url.startsWith('https://') && <><span aria-hidden>·</span><UrlLink className={link} href={message.url}>Open in Slack</UrlLink></>}
    </div>
  </li>)}</ol>;
}

function slackFallbackText(unavailable: boolean) {
  return unavailable ? 'Slack message (details unavailable)' : 'Slack message';
}

/** A queued request in two lines: channel, author and how many more wait, then the first message. */
export function SlackQueueRow({ id }: { id: string }) {
  const { messages, waiting, unavailable } = useSlackMessages(id), first = messages?.[0];
  if (!first) return <div className="min-w-0 flex-1 truncate text-xs leading-4 text-foreground">{slackFallbackText(unavailable)}</div>;
  const more = waiting + messages.length - 1;
  return <div data-slack-queue className="min-w-0 flex-1 text-xs leading-4">
    <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
      <span className="min-w-0 truncate">{first.channel.name ? <Channel channel={first.channel} /> : !first.author && 'Slack'}{first.channel.name && first.author && ' · '}{first.author}</span>
      {more > 0 && <span className="ml-auto shrink-0">+{more} more</span>}
    </div>
    <div className="truncate text-foreground">{first.text}</div>
  </div>;
}

/** A contact preview in two lines: Slack origin, channel and author, then the start of the message text. */
export function SlackContactPreview({ id, unread = false }: { id: string; unread?: boolean }) {
  const { messages, waiting, unavailable } = useSlackMessages(id), first = messages?.[0];
  if (!first) return <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{slackFallbackText(unavailable)}</span>;
  const more = waiting + messages.length - 1, hasLabel = !!(first.channel.name || first.author);
  return <span data-slack-contact className="block min-w-0 flex-1 text-xs leading-4">
    <span className="flex min-w-0 items-center gap-1 text-muted-foreground">
      <span className="min-w-0 truncate">Slack{hasLabel && ' · '}{first.channel.name && <Channel channel={first.channel} />}{first.channel.name && first.author && ' · '}{first.author}</span>
      {more > 0 && <span className="ml-auto shrink-0">+{more} more</span>}
    </span>
    {first.text && <span className={`block truncate ${unread ? 'text-foreground' : 'text-muted-foreground'}`}>{first.text}</span>}
  </span>;
}
