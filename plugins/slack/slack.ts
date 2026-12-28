import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { Link, Store } from "./store";
import { channelId } from "./routing";
import { slackFileUrl } from "./files";

export class SlackError extends Error {
  constructor(public code: string) {
    super("Slack API: " + code);
  }
}
export type Identity = { team: string; workspace: string; bot: string; botId: string };
const channel = z.object({ id: channelId, name: z.string(), is_private: z.boolean().default(false) });
export type Channel = z.infer<typeof channel>;
const page = z.object({
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
  has_more: z.boolean().optional(),
});
const root = z.object({
  ts: z.string(),
  thread_ts: z.string().optional(),
  reply_count: z.number().optional(),
  latest_reply: z.string().optional(),
});

export class Slack {
  reactionRetryAt = 0;
  scopes: Set<string> | null = null;
  constructor(
    private botToken: string,
    private appToken: string,
    public signal: AbortSignal,
  ) {}
  async download(url: string) {
    if (!slackFileUrl(url)) throw new Error("Untrusted Slack file URL");
    return fetch(url, { headers: { Authorization: "Bearer " + this.botToken }, redirect: "manual",
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(15000)]) });
  }
  /** Send a file's bytes to the URL Slack gave for it. The URL carries its own authorization. */
  async upload(url: string, bytes: Uint8Array) {
    if (!slackFileUrl(url)) throw new Error("Untrusted Slack upload URL");
    const res = await fetch(url, { method: "POST", redirect: "error", body: new Uint8Array(bytes),
      headers: { "Content-Type": "application/octet-stream" },
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(30000)]) });
    if (!res.ok) throw new SlackError("http_" + res.status);
  }
  async call(method: string, args: Record<string, unknown> = {}, options: { once?: boolean } = {}): Promise<unknown> {
    const read = [
      "users.conversations",
      "users.info",
      "conversations.info",
      "conversations.history",
      "conversations.replies",
      "chat.getPermalink",
    ].includes(method);
    const url = new URL("https://slack.com/api/" + method);
    if (read) for (const [k, v] of Object.entries(args)) if (v != null) url.searchParams.set(k, String(v));
    // This method takes no JSON body.
    const form = method === "files.getUploadURLExternal";
    const token = method === "apps.connections.open" ? this.appToken : this.botToken;
    for (;;) {
      const res = await fetch(url, {
        method: read ? "GET" : "POST",
        redirect: "error",
        headers: {
          Authorization: "Bearer " + token,
          ...(read || form ? {} : { "Content-Type": "application/json; charset=utf-8" }),
        },
        body: read ? undefined : form ? new URLSearchParams(args as Record<string, string>) : JSON.stringify(args),
        signal: AbortSignal.any([this.signal, AbortSignal.timeout(15000)]),
      });
      const scopes = res.headers.get("x-oauth-scopes");
      if (method !== "apps.connections.open" && scopes !== null) this.scopes = new Set(scopes.split(",").map(scope => scope.trim()));
      if (res.status === 429) {
        if (options.once) throw new SlackError("ratelimited");
        const seconds = Number(res.headers.get("retry-after")) || 10;
        // A task can change or be unlinked during the wait. Recompute the mark on a later pass.
        if (method.startsWith("reactions.")) {
          this.reactionRetryAt = Date.now() + Math.max(1, seconds) * 1000;
          throw new SlackError("ratelimited");
        }
        await sleep(Math.max(1, seconds) * 1000, undefined, { signal: this.signal });
        continue;
      }
      if (!res.ok) throw new SlackError("http_" + res.status);
      const json = await res.json();
      const response = z.object({ ok: z.boolean(), error: z.string().optional() }).parse(json);
      if (!response.ok) throw new SlackError(response.error ?? "unknown_error");
      return json;
    }
  }
  async auth(): Promise<Identity> {
    const data = z
      .object({ team_id: z.string(), team: z.string(), user_id: z.string(), bot_id: z.string() })
      .parse(await this.call("auth.test"));
    return { team: data.team_id, workspace: data.team, bot: data.user_id, botId: data.bot_id };
  }
  async reaction(channel: string, timestamp: string, name: string, add: boolean) {
    try {
      await this.call(add ? "reactions.add" : "reactions.remove", { channel, timestamp, name });
    } catch (e) {
      if (!(e instanceof SlackError)) throw e;
      if (add ? e.code !== "already_reacted" : !["no_reaction", "invalid_name"].includes(e.code)) throw e;
    }
  }
  async *pages(method: string, input: Record<string, unknown>) {
    let cursor = "";
    for (;;) {
      const raw = await this.call(method, { ...input, limit: 100, ...(cursor ? { cursor } : {}) });
      const envelope = page.parse(raw);
      yield raw;
      const next = envelope.response_metadata?.next_cursor?.trim();
      if (!next && !envelope.has_more) break;
      if (!next || next === cursor) throw new SlackError("incomplete_page");
      cursor = next;
    }
  }
  async channels() {
    const result: Channel[] = [];
    for (const type of ["public_channel", "private_channel"]) {
      try {
        for await (const p of this.pages("users.conversations", { types: type, exclude_archived: true })) {
          result.push(...z.object({ channels: z.array(channel) }).parse(p).channels);
        }
      } catch (e) {
        if (!(e instanceof SlackError && e.code === "missing_scope")) throw e;
      }
    }
    return result;
  }
  async permalink(link: Link, ts: string) {
    return z
      .object({ permalink: z.string().url() })
      .parse(await this.call("chat.getPermalink", { channel: link.channel, message_ts: ts })).permalink;
  }
}

// Scan parent metadata even before the link. A new reply need not have a recent parent.
export async function recover(api: Slack, store: Store, link: Link, self: Identity, end = Date.now() / 1000) {
  const oldest = Math.max(link.since, link.covered);
  if (end <= oldest) return;
  const bounds = { channel: link.channel, latest: end.toFixed(6), inclusive: true };
  const ingest = (raw: unknown) => {
    const ts = Number(root.parse(raw).ts);
    if (ts > oldest && ts <= end) store.ingest(link, raw, self);
  };
  const pageMessages = z.object({ messages: z.array(z.unknown()) });
  // An Alerts link reads no replies, so it needs no older parents either.
  const history = link.purpose === "alerts" ? { ...bounds, oldest: oldest.toFixed(6) } : bounds;
  for await (const p of api.pages("conversations.history", history)) {
    if (!store.current(link.id)) return;
    for (const raw of pageMessages.parse(p).messages) {
      const parent = root.parse(raw);
      ingest(raw);
      if (store.current(link.id)?.purpose === "alerts") continue;
      if (!(parent.reply_count || parent.thread_ts === parent.ts) || Number(parent.latest_reply) <= oldest) continue;
      for await (const replies of api.pages("conversations.replies", {
        ...bounds,
        ts: parent.ts,
        oldest: oldest.toFixed(6),
      })) {
        if (!store.current(link.id)) return;
        for (const reply of pageMessages.parse(replies).messages) ingest(reply);
      }
    }
  }
  store.run("UPDATE links SET covered=max(covered,?) WHERE id=?", end, link.id);
}
