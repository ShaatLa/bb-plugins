import { cliCommand, defineCli, defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { Board } from "./board";
import { capture, costs } from "./costs";
import { Intake } from "./intake";
import { registerManager } from "./manager";
import { channelId } from "./routing";
import { connect, type Session } from "./socket";
import { Store } from "./store";

const target = z.object({ projectId: z.string().min(1), key: channelId });
const field = target.extend({ value: z.boolean() }).strict();
const page = z.object({
  connected: z.boolean(),
  workspace: z.string(),
  team: z.string(),
  problem: z.string(),
  channels: z.array(z.object({ id: channelId, name: z.string(), is_private: z.boolean() })),
  projects: z.array(z.object({ id: z.string(), prefix: z.string(), name: z.string(), result: z.boolean() })),
  links: z.array(z.object({ channel: z.string(), project: z.string() })),
});
export type Page = z.infer<typeof page>;
export const rpcContract = defineRpcContract({
  status: { input: z.null(), output: page },
  "config.get": { input: target.strict(), output: field },
  "config.set": { input: field.extend({ team: z.string().min(1) }), output: field },
});

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    appToken: { type: "string", secret: true, label: "App-level token", description: "Opens the Socket Mode connection." },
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
          await intake.drain(failed);
          if (current === session && !stopped) await dispatch();
        }
      } catch {
        failed();
      } finally {
        working = false;
      }
    })();
  }
  const dispatch = registerManager(bb, store, board, wake);
  let revision = 0,
    restart: AbortController | undefined;
  settings.onChange(() => {
    revision++;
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
            if (session) problem = "";
            changed();
          },
          wake,
          problem: warn,
        });
      }
    },
  });
  bb.background.schedule("reconcile", "* * * * *", async () => {
    if (!current) return;
    wake();
    const intake = new Intake(store, board, current.api, current.identity);
    try {
      await intake.complete();
      wake();
    } catch {
      failed();
    }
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
  async function config(input: z.infer<typeof target>, change?: { team: string; value: boolean }) {
    const s = session(),
      team = s.identity.team;
    const old = store.find(team, input.key);
    const projectId =
      change?.value === false && old?.project === input.projectId ? old.project : await resolve(input.projectId);
    if (change) {
      if (change.team !== team || (change.value && !(await s.api.channels()).some((c) => c.id === input.key))) {
        throw new Error("Workspace or channel changed. Refresh Slack settings.");
      }
      if (session() !== s) throw new Error("Slack connection changed. Try again.");
      if (!change.value && store.find(team, input.key)?.project !== projectId)
        throw new Error("Link changed. Refresh settings.");
      store.bind(team, input.key, change.value ? projectId : null);
      changed();
    }
    return { projectId, key: input.key, value: store.find(team, input.key)?.project === projectId };
  }
  bb.rpc.register(rpcContract, {
    "config.get": (input) => config(input),
    "config.set": (input) => config(input, input),
    async status() {
      const s = current;
      if (!s) return { connected: false, workspace: "", team: "", problem, channels: [], projects: [], links: [] };
      try {
        const channels = await s.api.channels();
        const projects = await Promise.all(
          (await board.projects()).map(async (p) => ({
            id: p.id,
            name: p.name,
            prefix: p.prefix,
            result: await board.requiresResult(p.id),
          })),
        );
        if (current !== s) throw new Error();
        const { team, workspace } = s.identity;
        return {
          connected: true,
          workspace,
          team,
          channels,
          projects,
          problem,
          links: store.links(team).map(({ channel, project }) => ({ channel, project })),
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
      summary: "Link Slack channels and measure manager replies",
      commands: {
        config: cliCommand({
          summary: "Read or change one channel link",
          options: { project: { ...project, required: true } },
          positionals: [
            { name: "action", description: "get or set", required: true },
            { name: "key", description: "Channel ID", required: true },
            { name: "value", description: "on or off" },
          ],
          async run({ options, positionals: { action, key, value } }) {
            const input = target.parse({ projectId: options.project, key });
            if (action === "get" && value === undefined) return { exitCode: 0, stdout: JSON.stringify(await config(input)) };
            if (action !== "set" || (value !== "on" && value !== "off"))
              throw new Error("Use config get CHANNEL or config set CHANNEL on|off");
            return {
              exitCode: 0,
              stdout: JSON.stringify(await config(input, { team: session().identity.team, value: value === "on" })),
            };
          },
        }),
        costs: cliCommand({
          summary: "Manager question coverage and API-equivalent spend",
          options: { project, json: { type: "boolean", description: "Machine-readable report" } },
          async run({ options }) {
            const projectId = options.project ? await resolve(options.project) : undefined;
            const rows = store.all<{ manager: string }>(
              "SELECT DISTINCT manager FROM jobs WHERE manager IS NOT NULL AND leader IS NULL AND started=1 AND start IS NULL",
            );
            for (const { manager } of rows) await capture(bb, store, manager).catch(() => {});
            const r = await costs(bb, store, projectId);
            return {
              exitCode: 0,
              stdout: options.json
                ? JSON.stringify(r)
                : [
                    `Messages ${r.messages} · answered ${r.answered} · offered ${r.offered} · skipped ${r.skipped} · pending ${r.pending}`,
                    `Failed ${r.failed} (including ${r.cancelled} cancelled)`,
                    `Manager turns measured ${r.measured}/${r.turns} · mixed ${r.mixed} · unknown ${r.unknown}`,
                    r.usd === null
                      ? "No attributable usage"
                      : `Measured windows: $${r.usd.toFixed(4)} API equivalent · ${r.tokens} tokens`,
                    ...(r.tokenomosUnavailable ? ["Tokenomos unavailable."] : []),
                  ].join("\n"),
            };
          },
        }),
      },
    }),
  );
}
