import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { Store } from "./store";
import { interact } from "./actions";
import { recover, Slack, type Identity } from "./slack";

export type Session = { api: Slack; identity: Identity };
const envelope = z.object({ type: z.string(), envelope_id: z.string(), payload: z.unknown() });
const event = z.object({
  team_id: z.string(),
  event: z.object({ channel: z.string() }).passthrough(),
  authorizations: z.array(z.object({ user_id: z.string() })).optional(),
});

export function receive(session: Session, store: Store, raw: unknown, failed: () => void) {
  const { identity, api } = session;
  const { team, bot } = identity;
  const data = envelope.parse(raw);
  let payload: unknown;
  if (data.type === "events_api") {
    const body = event.safeParse(data.payload);
    if (
      body.success &&
      body.data.team_id === team &&
      (!body.data.authorizations || body.data.authorizations.some((a) => a.user_id === bot))
    ) {
      const link = store.find(team, body.data.event.channel);
      if (link) store.ingest(link, body.data.event, identity);
    }
  } else if (data.type === "interactive") payload = interact(api, store, identity, data.payload, failed);
  return JSON.stringify({ envelope_id: data.envelope_id, payload });
}

type Hooks = { online: (session: Session | null) => void; wake: () => void; problem: (text: string) => void };
async function listen(session: Session, store: Store, hooks: Hooks) {
  const { api, identity } = session;
  const { url } = z.object({ url: z.string().startsWith("wss://") }).parse(await api.call("apps.connections.open"));
  api.signal.throwIfAborted();
  const socket = new WebSocket(url);
  const close = () => socket.close();
  const failed = () => hooks.problem("Slack action unavailable. Try again.");
  const catchUp = async () => {
    const end = Date.now() / 1000;
    for (const link of store.links(identity.team)) {
      try {
        await recover(api, store, link, identity, end);
      } catch {
        if (!api.signal.aborted) hooks.problem("Recovery incomplete. Check channel access and history permissions.");
      }
      if (!api.signal.aborted) hooks.wake();
    }
  };
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      close();
      finish();
    }, 30000);
    function finish() {
      api.signal.removeEventListener("abort", stop);
      clearTimeout(timer);
      resolve();
    }
    function stop() {
      close();
      finish();
    }
    api.signal.addEventListener("abort", stop, { once: true });
    socket.onclose = finish;
    socket.onerror = stop;
    socket.onmessage = ({ data }) => {
      if (api.signal.aborted) return;
      try {
        const input = JSON.parse(String(data));
        if (input.type === "disconnect") return stop();
        if (input.type === "hello") {
          clearTimeout(timer);
          hooks.online(session);
          hooks.wake();
          void catchUp().catch(failed);
          return;
        }
        const ack = receive(session, store, input, failed);
        socket.send(ack);
        hooks.wake();
      } catch {
        failed();
      }
    };
  });
}

export async function connect(store: Store, botToken: string, appToken: string, signal: AbortSignal, hooks: Hooks) {
  let delay = 1000;
  while (!signal.aborted) {
    const lifetime = new AbortController();
    const api = new Slack(botToken, appToken, AbortSignal.any([signal, lifetime.signal]));
    try {
      const identity = await api.auth();
      await listen({ api, identity }, store, {
        ...hooks,
        online: (s) => {
          delay = 1000;
          hooks.online(s);
        },
      });
    } catch {
      if (!signal.aborted) hooks.problem("Cannot connect. Check both tokens and Socket Mode.");
    } finally {
      lifetime.abort();
      hooks.online(null);
    }
    await sleep(delay, undefined, { signal }).catch(() => {});
    delay = Math.min(delay * 2, 60000);
  }
}
