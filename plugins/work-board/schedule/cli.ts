import { cliCommand, type PluginCliContext, type PluginCliResult, type PluginRpcHandlers } from "@get-bb/plugin-sdk";
import type { ScheduledStartInfo, tasksRpcContract } from "../shared/contract";
import { SCHEDULES_REMOVED, resolveCommand } from "./store";

type Domain = Pick<PluginRpcHandlers<typeof tasksRpcContract>, "startNow" | "resolveQueueStart" | "resolveScheduledStart">;

/** Helpers owned by cli/index.ts (addressing, error mapping, files), injected so this module never imports the big CLI file. */
export interface StartCliHost {
  domain: Domain;
  guard(action: () => Promise<string | PluginCliResult>): Promise<PluginCliResult>;
  task(address: string): Promise<{ id: string; key: string; projectId: string }>;
  readText(ctx: PluginCliContext, file: string): Promise<string>;
  fail(message: string): Error;
}

const JSON_OPTION = { type: "boolean", description: "Emit machine-readable JSON" } as const;
const KEY = { name: "key-or-id", description: "Task key such as ABC-12 or its ULID", required: true } as const;
const AGENT = { type: "string", placeholder: "provider/model", description: "Launch this provider and model itself in the project's default environment (for a project without Spawn Gate's Script or Card mode), e.g. codex/gpt-5; the model must be one the provider lists" } as const;
const REASONING = { type: "string", placeholder: "level", description: "With --agent: the reasoning level (default: the model's own)" } as const;
const PERMISSION = { type: "string", placeholder: "mode", description: "With --agent: accept-edits, auto or full (default auto)" } as const;
const RESOLVE = { type: "string", placeholder: "sent|not-sent", description: "Answer an earlier start to a session whose outcome is unknown: sent (it arrived) or not-sent (it did not; a new start is allowed). For a start already known to be sent but still held (its exact input is not yet confirmed finished), sent rechecks the host and releases the hold only when that input is proven finished; not-sent is refused" } as const;
const BRIEF_FILE = { type: "string", placeholder: "path", description: "Agent launch only: extra brief text for the session, read from this UTF-8 file" } as const;
const LAUNCHED = { type: "string", placeholder: "thr_...", description: "Answer a launch whose outcome is unknown: the thread it created; it is attached to the card" } as const;
const STOPPED = { type: "string", placeholder: "thr_...", description: "Answer an automatic launch whose outcome is unknown: its bound child, archived or deleted after failing to attach" } as const;
const NOT_LAUNCHED = { type: "boolean", description: "Answer a launch whose outcome is unknown: it created no session" } as const;
export const actorOf = (ctx: PluginCliContext) => ctx.threadId ?? process.env.BB_THREAD_ID ?? "owner";

function stateLine(start: ScheduledStartInfo): string {
  switch (start.state) {
    case "launching": return "Launching now";
    case "launched": return `Launched ${start.threadId}`;
    case "refused": return `Start refused${start.reasonCode ? ` (${start.reasonCode})` : ""}: ${start.error}`;
    case "unknown": return `Start outcome unknown: ${start.error}`;
    case "canceled": return "Canceled";
  }
}

/** Gate (with the text after `--`) or `--agent provider/model`, as the RPC's launch. */
async function launchFromOptions(host: StartCliHost, ctx: PluginCliContext, options: { agent?: string | undefined; reasoning?: string | undefined; permission?: string | undefined; briefFile?: string | undefined }, passthrough: readonly string[]) {
  if ((options.reasoning || options.permission) && !options.agent) throw host.fail("--reasoning and --permission apply to an --agent launch");
  if (!options.agent) {
    if (options.briefFile) throw host.fail("--brief-file applies to an --agent launch; a Spawn Gate builder writes its own brief");
    return { kind: "gate" as const, ...(passthrough.length ? { args: [...passthrough] } : {}) };
  }
  if (passthrough.length) throw host.fail("arguments after `--` apply to a Spawn Gate launch, not to --agent");
  const brief = options.briefFile ? await host.readText(ctx, options.briefFile) : undefined;
  const slash = options.agent.indexOf("/");
  if (slash < 1 || slash === options.agent.length - 1) throw host.fail("--agent takes provider/model, for example codex/gpt-5");
  const permission = options.permission;
  if (permission && !["accept-edits", "auto", "full"].includes(permission)) throw host.fail("--permission is accept-edits, auto or full");
  return { kind: "agent" as const, providerId: options.agent.slice(0, slash), model: options.agent.slice(slash + 1), ...(options.reasoning ? { reasoningLevel: options.reasoning } : {}), ...(permission ? { permissionMode: permission as "accept-edits" | "auto" | "full" } : {}), ...(brief?.trim() ? { brief } : {}) };
}

export function startCliCommands(host: StartCliHost) {
  const { domain, guard } = host;
  /** The final state of a Start now: launched is the answer; a refusal or an unknown outcome is an error with what to do next. */
  const startNowText = (key: string, start: ScheduledStartInfo) => {
    if (start.state === "launched") return `Started ${key}: launched ${start.threadId}. Nothing else was sent; the session works from its own brief.`;
    if (start.state === "unknown") throw host.fail(`${key}: the start outcome is unknown (${start.error}). A session may exist and nothing is retried. Check the project's threads, then run: ${resolveCommand(key)}`);
    if (start.error?.startsWith("not now:")) throw host.fail(`${key} was not started, ${start.error}. Nothing was started and nothing will retry by itself; run start again when it is ready.`);
    throw host.fail(`${key} was not started: the start was refused${start.reasonCode ? ` (${start.reasonCode})` : ""}: ${start.error}. The refusal is written on the card.`);
  };
  return {
    // Answers `schedule` and every `schedule …` form: cli/index.ts drops whatever follows the word before this runs.
    schedule: cliCommand({
      summary: "Removed: Work Board no longer starts cards on a schedule",
      hidden: true,
      options: { json: JSON_OPTION },
      run: () => guard(async () => { throw host.fail(`${SCHEDULES_REMOVED} To answer a start whose outcome is unknown: ${resolveCommand("KEY")}, or --stopped <thread> for the stopped child of an automatic start.`); }),
    }),
    start: cliCommand({
      summary: "Start a card now: Work Board launches its session at once through the project's Spawn Gate builder (or an agent), and tells you how it ended",
      description: [
        "The launch is validated first (Spawn Gate's dry run, or the agent catalog); nothing is stored if it is refused. The admission, pace and provider rules apply and the outcome is launched, refused or unknown.",
        "It never retries by itself: a refusal that only says \"not now\" (pace, provider or parent not ready) is returned to you, and you decide when to run it again. A card with an unfinished predecessor, an unresolved start or a closed status is refused.",
        "An unknown outcome waits for an answer: check the project's threads, then --launched, --stopped or --not-launched.",
        "The usual way to use it is after the manager's reminder that the first card with no lead in the project queue can start. Start does not check capacity: bb holds the turn when the host is full.",
        "A card queued for a lead session (it is that lead's current card) is not launched, whatever its rank in the project queue: start EXA-2 sends it to that session (nothing else is sent), and moves it to In Progress once the send is confirmed. It takes no builder arguments and no --agent. A send whose outcome is unknown is never repeated by itself: after checking the session, answer it with --resolve sent|not-sent. An accepted send keeps a delivery hold until the host shows its exact input finished (or the session is archived or deleted): while it is held no other start of the card is made and the slot stays counted; --resolve sent rechecks it without resending.",
        "Example: bb work-board start EXA-1                       (the project's builder arguments)",
        "         bb work-board start EXA-2                       (queued for a lead: sent to that session)",
        "         bb work-board start EXA-2 --resolve sent        (answer an unknown start to a session)",
        "         bb work-board start EXA-1 --not-launched        (answer an unknown launch)",
        "         bb work-board start EXA-1 -- --card EXA-1 --role impl --machine m1",
        "         bb work-board start EXA-1 --agent codex/gpt-5 --reasoning high   (a project without Spawn Gate's Script or Card mode)",
      ].join("\n"),
      positionals: [KEY],
      passthrough: true,
      options: { agent: AGENT, reasoning: REASONING, permission: PERMISSION, "brief-file": BRIEF_FILE, resolve: RESOLVE, launched: LAUNCHED, stopped: STOPPED, "not-launched": NOT_LAUNCHED, json: JSON_OPTION },
      constraints: [{ kind: "at-most-one", options: ["resolve", "launched", "stopped", "not-launched"] }],
      run: (input, ctx) => guard(async () => {
        const task = await host.task(input.positionals["key-or-id"]);
        const { agent, reasoning, permission, resolve, launched, stopped } = input.options;
        const answersLaunch = launched !== undefined || stopped !== undefined || input.options["not-launched"];
        if ((resolve !== undefined || answersLaunch) && (agent || reasoning || permission || input.options["brief-file"] || input.passthrough.length))
          throw host.fail(`${resolve !== undefined ? "--resolve" : "--launched, --stopped and --not-launched"} answer${resolve !== undefined ? "s" : ""} an earlier start; no launch options apply`);
        if (answersLaunch) {
          const { scheduledStart } = await domain.resolveScheduledStart({
            taskId: task.id,
            ...(launched !== undefined ? { launchedThreadId: launched } : stopped !== undefined ? { stoppedThreadId: stopped } : { notLaunched: true }),
            actor: actorOf(ctx),
          });
          return input.options.json ? JSON.stringify({ key: task.key, scheduledStart }) : `${task.key}: ${stateLine(scheduledStart)}`;
        }
        if (resolve !== undefined) {
          if (resolve !== "sent" && resolve !== "not-sent") throw host.fail("--resolve takes sent or not-sent");
          const { queueStart } = await domain.resolveQueueStart({ taskId: task.id, outcome: resolve, actor: actorOf(ctx) });
          return input.options.json ? JSON.stringify({ key: task.key, queueStart }) : `${task.key}: the start to ${queueStart.threadId} is now ${queueStart.state === "sent" ? "recorded as sent" : "recorded as not sent; a new start is allowed"}.`;
        }
        const launch = await launchFromOptions(host, ctx, { agent, reasoning, permission, briefFile: input.options["brief-file"] }, input.passthrough);
        const result = await domain.startNow({ taskId: task.id, launch, actor: actorOf(ctx) });
        if ("queueStart" in result) return input.options.json ? JSON.stringify({ key: task.key, queueStart: result.queueStart }) : `Started ${task.key}: sent to ${result.queueStart.threadId}, the session whose queue it is first in. Nothing else was sent.`;
        return input.options.json ? JSON.stringify({ key: task.key, scheduledStart: result.scheduledStart }) : startNowText(task.key, result.scheduledStart);
      }),
    }),
  };
}
