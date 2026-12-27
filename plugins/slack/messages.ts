import { z } from "zod";
import type { Slack } from "./slack";
import type { Session } from "./socket";
import type { Job, Link, Row, Store } from "./store";

const outcome = z.enum(["waiting", "working", "answered", "offered", "created", "skipped", "failed", "cancelled"]);
const reply = z.object({ text: z.string(), at: z.number() });
export const messagesInput = z.object({ id: z.string() }).strict();
export const messagesOutput = z.object({
  messages: z.array(
    z.object({
      channel: z.object({ name: z.string(), private: z.boolean().nullable() }),
      author: z.string(),
      text: z.string(),
      at: z.number(),
      url: z.string(),
      outcome,
      reply: reply.nullable(),
      card: z.string().nullable(),
    }),
  ),
  waiting: z.number(),
});

const outcomes: Record<Exclude<Job["state"], "rerouted">, z.infer<typeof outcome>> = {
  waiting: "waiting",
  queued: "waiting",
  sent: "waiting",
  read: "working",
  posting: "working",
  answered: "answered",
  offered: "offered",
  skipped: "skipped",
  failed: "failed",
  cancelled: "cancelled",
  unconfirmed: "failed",
};
// Slack writes a link as <address> or <address|label>. A person reads the label; the address is the agent's.
const labels = (text: string) =>
  text.replace(/<((?:https?|mailto|tel):[^<>|\s]*)(?:\|([^<>]*))?>/g, (_, url, label) => (label?.trim() ? label : url));
// Links first: a typed "<" arrives as "&lt;" and is not one.
const plain = (text: string) => labels(text).replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
const at = (ts: string) => Math.round(Number(ts) * 1000);

// Successful Slack reads are kept for the connection; a failed one is tried again next time.
const cache = new WeakMap<Slack, Map<string, Promise<unknown>>>();
function read<T>(api: Slack, key: string, load: () => Promise<T>, empty: T) {
  const map = cache.get(api) ?? new Map<string, Promise<unknown>>();
  cache.set(api, map);
  let found = map.get(key) as Promise<T> | undefined;
  if (!found) {
    found = load();
    map.set(key, found);
    found.catch(() => map.delete(key));
  }
  return found.catch(() => empty);
}

const channelInfo = z.object({ channel: z.object({ name: z.string(), is_private: z.boolean() }) });
const userInfo = z.object({
  user: z.object({
    name: z.string(),
    profile: z.object({ display_name: z.string().optional(), real_name: z.string().optional() }).optional(),
  }),
});
const thread = z.object({
  messages: z.array(
    z.object({
      ts: z.string(),
      user: z.string().optional(),
      text: z.string().default(""),
      blocks: z.array(z.object({ type: z.string() })).optional(),
    }),
  ),
});
// `posted` is our clock right after Slack accepted the post, so it is close to the post's own time.
const postWindow = 5_000;

// Before replies were stored only Slack has them. Take a bot post without buttons (offers carry them) only when
// there is no doubt: the single one at the delivery time, or without that time a lone answer in a lone post.
async function pastReply(store: Store, { api, identity }: Session, link: Link, job: Job) {
  const lone = () =>
    store.all("SELECT 1 FROM jobs WHERE link=? AND root=? AND state='answered'", job.link, job.root).length === 1;
  if (job.posted === null && !lone()) return null;
  const posts = [];
  for await (const page of api.pages("conversations.replies", { channel: link.channel, ts: job.root })) {
    posts.push(
      ...thread
        .parse(page)
        .messages.filter((m) => m.user === identity.bot && !m.blocks?.some((b) => b.type === "actions")),
    );
  }
  const own = job.posted === null ? posts : posts.filter((m) => Math.abs(job.posted! - at(m.ts)) <= postWindow);
  return own.length === 1 ? { text: plain(own[0].text), at: at(own[0].ts) } : null;
}

// A thread has one card: only the offer that created it says so.
function createdCard(store: Store, job: Job, message: string) {
  const card = job.state === "offered" ? store.card(job.link, job.root) : undefined;
  if (!card) return;
  if (card.source) return card.source === message ? card : undefined;
  // A card made before its source was recorded: only a thread with a single offer tells.
  const offers = store.all("SELECT 1 FROM jobs WHERE link=? AND root=? AND state='offered'", job.link, job.root);
  return offers.length === 1 ? card : undefined;
}

/** What happened to the messages behind one `[slack-question <id>]` line. */
export async function messages(store: Store, session: Session | null, id: string) {
  const asked = store.all<{ id: string; source: string }>(
    "SELECT id,coalesce(source,id) AS source FROM jobs WHERE id=? OR leader=?",
    id,
    id,
  );
  // A rerouted message goes on under a new job: report that one.
  const current = (source: string) =>
    store.one<Job>("SELECT * FROM jobs WHERE coalesce(source,id)=? AND state!='rerouted' ORDER BY rowid DESC", source);
  const found = asked
    .flatMap(({ source }) => {
      const job = current(source),
        row = store.row(source),
        link = job && store.current(job.link);
      return job && row && link ? [{ job, row, link }] : [];
    })
    .sort((a, b) => Number(a.row.ts) - Number(b.row.ts));

  const source = asked.find((a) => a.id === id)?.source;
  const own = found.find((f) => f.row.id === source)?.job;
  const listed = new Set(found.map((f) => f.row.id));
  const waiting =
    own && outcomes[own.state as keyof typeof outcomes] === "waiting"
      ? store
          .all<{ source: string }>(
            "SELECT coalesce(source,id) AS source FROM jobs WHERE link=? AND state='waiting'",
            own.link,
          )
          .filter((j) => !listed.has(j.source)).length
      : 0;

  const view = async ({ job, row, link }: { job: Job; row: Row; link: Link }) => {
    const slack = session?.identity.team === link.team ? session : null;
    const card = createdCard(store, job, row.id);
    const answered = job.state === "answered";
    const stored = answered && row.reply !== null ? { text: labels(row.reply), at: job.posted! } : null;
    const [channel, author, url, past] = await Promise.all([
      slack
        ? read(
            slack.api,
            "channel:" + link.channel,
            async () => {
              const { channel } = channelInfo.parse(
                await slack.api.call("conversations.info", { channel: link.channel }),
              );
              return { name: channel.name, private: channel.is_private as boolean | null };
            },
            { name: "", private: null },
          )
        : { name: "", private: null },
      slack
        ? read(
            slack.api,
            "user:" + row.user,
            async () => {
              const { user } = userInfo.parse(await slack.api.call("users.info", { user: row.user }));
              return user.profile?.display_name || user.profile?.real_name || user.name;
            },
            "",
          )
        : "",
      slack ? read(slack.api, "url:" + link.id + row.ts, () => slack.api.permalink(link, row.ts), "") : "",
      slack && answered && !stored
        ? read(slack.api, "reply:" + job.id, () => pastReply(store, slack, link, job), null)
        : null,
    ]);
    return {
      channel,
      author,
      text: plain(row.text),
      at: at(row.ts),
      url,
      outcome: card ? ("created" as const) : outcomes[job.state as keyof typeof outcomes],
      reply: stored ?? past,
      card: card?.key ?? null,
    };
  };
  return { messages: await Promise.all(found.map(view)), waiting };
}
