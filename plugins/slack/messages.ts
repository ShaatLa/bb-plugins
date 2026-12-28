import { z } from "zod";
import { storedFiles } from "./files";
import type { Slack } from "./slack";
import type { Session } from "./socket";
import { clarification, type Job, type Link, type Row, type Store } from "./store";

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
function cached<T>(api: Slack, key: string, load: () => Promise<T>): Promise<T> {
  const map = cache.get(api) ?? new Map<string, Promise<unknown>>();
  cache.set(api, map);
  let found = map.get(key) as Promise<T> | undefined;
  if (!found) {
    found = load();
    map.set(key, found);
    found.catch(() => map.delete(key));
  }
  return found;
}
function read<T>(api: Slack, key: string, load: () => Promise<T>, empty: T) {
  return cached(api, key, load).catch(() => empty);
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
const userName = (api: Slack, id: string) =>
  read(
    api,
    "user:" + id,
    async () => {
      const { user } = userInfo.parse(await api.call("users.info", { user: id }));
      return user.profile?.display_name || user.profile?.real_name || user.name;
    },
    "",
  );
const loadChannel = (api: Slack, id: string) =>
  cached(api, "channel:" + id, async () => {
    const { channel } = channelInfo.parse(await api.call("conversations.info", { channel: id }));
    return { name: channel.name, private: channel.is_private as boolean | null };
  });
export const channelName = async (api: Slack, id: string) => (await loadChannel(api, id)).name;
const channelOf = (api: Slack, id: string) =>
  loadChannel(api, id).catch(() => ({ name: "", private: null as boolean | null }));

// What else Slack writes in angle brackets: <@user>, <#channel> and <!group, broadcast or date>, each maybe with |label.
const code = /<([@#!])([^<>|\s]+)(?:\|([^<>]*))?>/g;
/** A task title from a message, without the bot's mention and Slack's codes. */
export async function title(api: Slack, bot: string, row: Row) {
  // A bot's rich text leaves mentions as bare ids, without the brackets. Those inside links stay as they are.
  const bare = /(?<![A-Za-z0-9<\/=])[@#][UWCGS](?=[A-Z0-9]*\d)[A-Z0-9]{7,}(?![A-Za-z0-9])/g;
  const text = row.alert ? row.text.replace(bare, "<$&>") : row.text;
  const names = await Promise.all(
    [...text.matchAll(code)].map(async ([, sign, id, label]) => {
      if (sign === "!") return label || (/^(here|channel|everyone)$/.test(id) ? "@" + id : "");
      if (sign === "@" && id === bot) return "";
      const name = label || (sign === "@" ? await userName(api, id) : (await channelOf(api, id)).name);
      return name && sign + name.replace(/^[@#]/, "");
    }),
  );
  // \0 marks a removed code, so that formatting or brackets directly around it go too.
  let left = text.replace(code, () => names.shift() || "\0"),
    before = "";
  while (left !== before) {
    before = left;
    left = left.replace(/([*_~`])\0(?:[\s,:;]*\0)*\1|\(\0(?:[\s,:;]*\0)*\)|\[\0(?:[\s,:;]*\0)*\]/g, "\0");
  }
  const shown = plain(left.replaceAll("\0", ""))
    .replace(/\s+/g, " ")
    // A removed mention leaves its comma or colon behind.
    .replace(/^[\s,:;]+/, "")
    .trim();
  return (shown || storedFiles(row.files)[0]?.name || "Сообщение из Slack").slice(0, 120);
}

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
        .messages.filter((m) => m.user === identity.bot && m.text !== clarification && !m.blocks?.some((b) => b.type === "actions")),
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
      slack ? channelOf(slack.api, link.channel) : { name: "", private: null },
      slack ? userName(slack.api, row.user) : "",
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
      outcome: card ? ("created" as const) : row.promised && ["waiting", "queued", "sent", "read"].includes(job.state)
        ? ("waiting" as const) : outcomes[job.state as keyof typeof outcomes],
      reply: stored ?? past,
      card: card?.key ?? null,
    };
  };
  return { messages: await Promise.all(found.map(view)), waiting };
}
