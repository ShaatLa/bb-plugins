import { cliCommand, defineCli, defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { Board } from "./board";
import { capture, costs } from "./costs";
import { Intake } from "./intake";
import { Fills } from "./fill";
import { messages, messagesInput, messagesOutput } from "./messages";
import { registerManager } from "./manager";
import { settingValues, type Setting } from "./session";
import { channelId } from "./routing";
import { connect, type Session } from "./socket";
import { Store, type Use } from "./store";

const setting = z.enum(["answerer", "sessionRole", "sessionTier", "cardRole", "cardTier", "cardEffort"]);
const target = z.object({ projectId: z.string().min(1), key: z.union([setting, channelId]) });
const use = { purpose: z.enum(["discussion", "alerts"]), delay: z.union([z.literal(0), z.literal(5)]) };
const readAfters = { "0": 0, "5": 5 } as const;
const field = target
  .extend({
    value: z.union([z.boolean(), z.string()]),
    purpose: use.purpose.optional(),
    delay: use.delay.optional(),
  })
  .strict();
const page = z.object({
  connected: z.boolean(),
  workspace: z.string(),
  team: z.string(),
  problem: z.string(),
  channels: z.array(z.object({ id: channelId, name: z.string(), is_private: z.boolean() })),
  projects: z.array(
    z.object({
      id: z.string(),
      prefix: z.string(),
      name: z.string(),
      result: z.boolean(),
      answerer: z.enum(["manager", "session"]),
      sessionRole: z.string(),
      sessionTier: z.string(),
      cardRole: z.string(), cardTier: z.string(), cardEffort: z.string(),
      session: z.string(),
      problem: z.string(),
      roles: z.array(z.string()),
      tiers: z.array(z.string()),
      rolesProblem: z.string(),
    }),
  ),
  links: z.array(z.object({ channel: z.string(), project: z.string(), ...use })),
});
export type Page = z.infer<typeof page>;
export const rpcContract = defineRpcContract({
  status: { input: z.null(), output: page },
  "config.get": { input: target.strict(), output: field },
  "config.set": { input: field.extend({ team: z.string().min(1).optional() }), output: field },
  "messages.get": { input: messagesInput, output: messagesOutput, tags: () => ["messages"] },
});

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    appToken: {
      type: "string",
      secret: true,
      label: "App-level token",
      description: "Opens the Socket Mode connection.",
    },
    botToken: {
      type: "string",
      secret: true,
      label: "Bot token",
      description: "Reads linked channels and replies in threads.",
    },
  });
  const board = new Board(bb),
    store = new Store(bb);
  let current: Session | null = null,
    problem = "",
    working = false,
    dirty = false,
    syncing = false,
    stopped = false;
  const changed = () => {
    if (!stopped) bb.realtime.publish("slack-changed", {});
  };
  const warn = (text: string) => {
    if (problem !== text && !stopped) {
      problem = text;
      bb.log.warn(text);
      changed();
    }
  };
  const failed = () => warn("A Slack or Work Board operation failed. Pending work will retry.");
  const syncSources = async (session: Session) => {
    if (syncing || stopped || current !== session) return;
    syncing = true;
    try {
      await new Intake(store, board, session.api, session.identity).syncSources(failed);
    } catch {
      failed();
    } finally {
      syncing = false;
    }
  };
  function wake() {
    if (stopped || !current) return;
    dirty = true;
    if (working) return;
    working = true;
    void (async () => {
      try {
        while (dirty && current && !stopped) {
          dirty = false;
          const session: Session = current;
          const intake = new Intake(store, board, session.api, session.identity);
          if (await intake.drain(failed)) dirty = true;
          void fills.pass();
          if (current === session && !stopped) await dispatch();
        }
      } catch {
        failed();
      } finally {
        working = false;
      }
    })();
  }
  const { dispatch, sessions } = registerManager(bb, store, board, wake, () => current?.api);
  const fills = new Fills(bb, store, board, sessions, wake);
  store.onDiscussion = (link, id) => {
    const session = current;
    if (session) void new Intake(store, board, session.api, session.identity).reactWaitingRow(link, id);
  };
  let revision = 0,
    restart: AbortController | undefined;
  settings.onChange(() => {
    revision++;
    store.reactions.clear();
    store.waitingReactions.clear();
    restart?.abort();
  });
  bb.onDispose(() => {
    stopped = true;
    restart?.abort();
  });
  bb.background.service("socket", {
    async start(signal) {
      while (!signal.aborted && !stopped) {
        const version = revision;
        const config = await settings.get();
        if (version !== revision) continue;
        restart = new AbortController();
        const active = AbortSignal.any([signal, restart.signal]);
        problem = "";
        changed();
        const { botToken, appToken } = config;
        if (!botToken || !appToken) {
          if (!active.aborted)
            await new Promise<void>((resolve) => active.addEventListener("abort", () => resolve(), { once: true }));
          continue;
        }
        await connect(store, botToken, appToken, active, {
          online(session) {
            current = session;
            if (session) {
              problem = "";
              void syncSources(session);
            }
            changed();
          },
          wake,
          problem: warn,
        });
      }
    },
  });
  bb.background.schedule("reconcile", "* * * * *", async () => {
    await sessions.reconcile();
    void fills.pass();
    if (!current) return;
    const session = current;
    wake();
    const intake = new Intake(store, board, session.api, session.identity);
    try {
      const changes = await intake.complete();
      wake();
      await intake.react(changes);
      await syncSources(session);
    } catch {
      failed();
    }
    await intake.syncQueue();
  });

  async function resolve(name: string) {
    const found = (await board.projects()).find((p) => p.id === name || p.prefix.toLowerCase() === name.toLowerCase());
    if (!found) throw new Error("Unknown Work Board project.");
    return found.id;
  }
  const session = () => {
    if (!current || current.api.signal.aborted) throw new Error("Slack is not connected.");
    return current;
  };
  async function config(
    input: z.infer<typeof target>,
    change?: Partial<Use> & { team?: string; value: boolean | string },
  ) {
    const isSetting = setting.safeParse(input.key).success;
    if (isSetting) {
      const key = input.key as Setting,
        projectId = await resolve(input.projectId);
      if (change) {
        sessions.set(projectId, key, settingValues[key].parse(change.value));
        changed();
      }
      const row = sessions.get(projectId);
      return { projectId, key, value: { answerer: row.mode, sessionRole: row.role, sessionTier: row.tier, cardRole: row.cardRole, cardTier: row.cardTier, cardEffort: row.cardEffort }[key] };
    }
    const s = session(),
      team = s.identity.team;
    const old = store.find(team, input.key);
    const projectId =
      change?.value === false && old?.project === input.projectId ? old.project : await resolve(input.projectId);
    if (change) {
      if (typeof change.value !== "boolean") throw new Error("A channel link is on or off.");
      if (change.team !== team || (change.value && !(await s.api.channels()).some((c) => c.id === input.key))) {
        throw new Error("Workspace or channel changed. Refresh Slack settings.");
      }
      if (session() !== s) throw new Error("Slack connection changed. Try again.");
      if (!change.value && store.find(team, input.key)?.project !== projectId)
        throw new Error("Link changed. Refresh settings.");
      const { purpose, delay } = change;
      store.bind(team, input.key, change.value ? projectId : null, undefined, { purpose, delay });
      changed();
    }
    const link = store.find(team, input.key);
    if (link?.project !== projectId) return { projectId, key: input.key, value: false };
    return { projectId, key: input.key, value: true, purpose: link.purpose, delay: link.delay };
  }
  bb.rpc.register(rpcContract, {
    "config.get": (input) => config(input),
    "config.set": (input) => config(input, input),
    "messages.get": ({ id }) => messages(store, current?.api.signal.aborted ? null : current, id),
    async status() {
      const s = current;
      if (!s) return { connected: false, workspace: "", team: "", problem, channels: [], projects: [], links: [] };
      try {
        const channels = await s.api.channels();
        const { team, workspace } = s.identity;
        const links = store.links(team);
        const projects = await Promise.all(
          (await board.projects()).map(async (p) => {
            const row = sessions.get(p.id);
            // Only a linked project that uses a session needs Spawn Gate's lists.
            const options =
              links.some((l) => l.project === p.id)
                ? await sessions.options(p.linkedBbProjectId)
                : { roles: [], tiers: [], rolesProblem: "" };
            return {
              id: p.id,
              name: p.name,
              prefix: p.prefix,
              result: await board.requiresResult(p.id),
              answerer: row.mode,
              sessionRole: row.role,
              sessionTier: row.tier,
              cardRole: row.cardRole, cardTier: row.cardTier, cardEffort: row.cardEffort,
              session: row.thread ?? "",
              problem: row.problem,
              ...options,
            };
          }),
        );
        if (current !== s) throw new Error();
        return {
          connected: true,
          workspace,
          team,
          channels,
          projects,
          problem: [
            problem,
            ...["files:read", "files:write"].map((scope) =>
              s.api.scopes && !s.api.scopes.has(scope) ? `Missing ${scope}: reinstall the Slack app after granting it.` : "",
            ),
          ].filter(Boolean).join(" "),
          links: links.map(({ channel, project, purpose, delay }) => ({ channel, project, purpose, delay })),
        };
      } catch {
        throw new Error("Cannot load channel links. Check Slack permissions and Work Board.");
      }
    },
  });
  const project = { type: "string" as const, description: "Work Board prefix or tracker ID" };
  bb.cli.register(
    defineCli({
      name: "slack",
      summary: "Link Slack channels, choose who answers and measure replies",
      commands: {
        config: cliCommand({
          summary: "Read or change a channel link or who answers",
          options: {
            project: { ...project, required: true },
            "used-for": { type: "string", description: "Channel link: discussion or alerts" },
            "read-after": { type: "string", description: "Alerts channel: read after 0 or 5 minutes" },
          },
          positionals: [
            { name: "action", description: "get or set", required: true },
            { name: "key", description: "Channel ID, answerer, sessionRole, sessionTier, cardRole, cardTier or cardEffort", required: true },
            { name: "value", description: "on or off; manager or session; a role or tier name, or empty" },
          ],
          async run({ options, positionals: { action, key, value } }) {
            const input = target.parse({ projectId: options.project, key });
            if (action === "get" && value === undefined)
              return { exitCode: 0, stdout: JSON.stringify(await config(input)) };
            const channel = !setting.safeParse(input.key).success;
            const usedFor = options["used-for"],
              readAfter = options["read-after"];
            const linking = channel && value === "on";
            if (action !== "set" || value === undefined || (channel && value !== "on" && value !== "off"))
              throw new Error("Use config get KEY, config set CHANNEL on|off or config set SETTING VALUE");
            if (!linking && (usedFor !== undefined || readAfter !== undefined))
              throw new Error("--used-for and --read-after go with config set CHANNEL on");
            const change = channel
              ? {
                  team: session().identity.team,
                  value: value === "on",
                  purpose: use.purpose.optional().parse(usedFor),
                  delay: readAfter === undefined ? undefined : readAfters[z.enum(["0", "5"]).parse(readAfter)],
                }
              : { value };
            return { exitCode: 0, stdout: JSON.stringify(await config(input, change)) };
          },
        }),
        costs: cliCommand({
          summary: "Question coverage, waiting times and API-equivalent spend",
          options: { project, json: { type: "boolean", description: "Machine-readable report" } },
          async run({ options }) {
            const projectId = options.project ? await resolve(options.project) : undefined;
            const rows = store.all<{ manager: string }>(
              "SELECT DISTINCT manager FROM jobs WHERE manager IS NOT NULL AND leader IS NULL AND started=1 AND start IS NULL",
            );
            for (const { manager } of rows) await capture(bb, store, manager).catch(() => {});
            const r = await costs(bb, store, projectId);
            const seconds = (ms: number | null) => (ms === null ? "–" : (ms / 1000).toFixed(1) + " s");
            const group = (label: string, g: typeof r.manager) =>
              `${label}: answered ${g.answered} · offered ${g.offered} · skipped ${g.skipped} · failed ${g.failed} · ` +
              `pending ${g.pending} · ${g.usd === null ? "no attributable usage" : `$${g.usd.toFixed(4)} · ${g.tokens} tokens`} · ` +
              `median wait ${seconds(g.queueWaitMs)}, processing ${seconds(g.processingMs)}, total ${seconds(g.totalMs)}`;
            const a = r.alerts;
            const spent = a.usd === null ? "no attributable usage" : `$${a.usd.toFixed(4)} · ${a.tokens} tokens`;
            const alerts =
              `Alerts: received ${a.received} · waiting for the delay ${a.waiting} · deleted before reading ${a.deleted} · ` +
              `answered ${a.answered} · offered ${a.offered} · skipped ${a.skipped} · failed ${a.failed} · ` +
              `unconfirmed ${a.unconfirmed} · pending ${a.pending} · ${spent}`;
            return {
              exitCode: 0,
              stdout: options.json
                ? JSON.stringify(r)
                : [
                    `Messages ${r.messages} · answered ${r.answered} · offered ${r.offered} · skipped ${r.skipped} · pending ${r.pending}`,
                    `Failed ${r.failed} (including ${r.cancelled} cancelled)`,
                    `Turns measured ${r.measured}/${r.turns} · mixed ${r.mixed} · unknown ${r.unknown}`,
                    r.usd === null
                      ? "No attributable usage"
                      : `Measured windows: $${r.usd.toFixed(4)} API equivalent · ${r.tokens} tokens`,
                    group("Manager", r.manager),
                    group("Session", r.session),
                    alerts,
                    ...(r.tokenomosUnavailable ? ["Tokenomos unavailable."] : []),
                  ].join("\n"),
            };
          },
        }),
      },
    }),
  );
}
