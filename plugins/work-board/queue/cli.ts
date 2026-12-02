import { cliCommand, type PluginCliContext, type PluginCliResult, type PluginRpcHandlers } from "@get-bb/plugin-sdk";
import type { tasksRpcContract } from "../shared/contract";

type Domain = Pick<PluginRpcHandlers<typeof tasksRpcContract>, "queueList" | "queueAdd" | "queueMove" | "queueRemove" | "queueIdleReport" | "workingNotStartedReport">;

/** Helpers owned by cli/index.ts (addressing, error mapping), injected so this module never imports the big CLI file. */
export interface QueueCliHost {
  domain: Domain;
  group(name: string, summary: string, subcommands: readonly (readonly [string, string])[]): ReturnType<typeof cliCommand>;
  guard(action: () => Promise<string | PluginCliResult>): Promise<PluginCliResult>;
  task(address: string): Promise<{ id: string; key: string; projectId: string }>;
  project(address: string): Promise<{ id: string; prefix: string }>;
  fail(message: string): Error;
}

const JSON_OPTION = { type: "boolean", description: "Emit machine-readable JSON" } as const;
const PROJECT_OPTION = { type: "string", placeholder: "prefix-or-id", description: "Tracker project prefix or id such as ABC, never a bb project id (proj_...)" } as const;
const THREAD_OPTION = { type: "string", placeholder: "thr_...", description: "Executor thread whose queue it is" } as const;
const START_OPTION = { type: "boolean", description: "The project's start queue instead of an executor thread's: cards that wait to be started, in order; the manager is reminded once when the first can start" } as const;
const KEY = { name: "key-or-id", description: "Task key such as ABC-12 or its ULID", required: true } as const;
const POSITION = { type: "integer", min: 1, max: 1000, description: "Place in the queue; 1 is the current card" } as const;
/** Where a card stands after an add or a move; the start queue has no current card and no thread. */
const placeText = (key: string, result: { kind: "executor" | "start"; threadId: string | null; position: number }) =>
  result.kind === "start" ? `${key} is #${result.position} in the start queue` : `${key} is ${result.position === 1 ? "current" : `queued #${result.position}`} for ${result.threadId}`;
const actorOf = (ctx: PluginCliContext) => ctx.threadId ?? process.env.BB_THREAD_ID ?? "owner";

export function queueCliCommands(host: QueueCliHost) {
  const { domain, guard } = host;
  /** Without --thread the caller's own queue; `add` names the executor explicitly. */
  const threadOf = (ctx: PluginCliContext, option: string | undefined) => {
    const id = option ?? ctx.threadId ?? process.env.BB_THREAD_ID;
    if (!id) throw host.fail("missing --thread and BB_THREAD_ID is not set");
    return id;
  };
  const checkProject = async (address: string | undefined, task: { key: string; projectId: string }) => {
    if (address && (await host.project(address)).id !== task.projectId) throw host.fail(`${task.key} is not in project ${address}; a card joins only the queue of its own project`);
  };
  return {
    queue: host.group("queue", "The manual work queue of an executor thread: the first card is current, the rest wait; nothing starts by itself, the manager is reminded and starts the next card", [
      ["list", "Show a thread's queue, or with --start the project's start queue, per project"],
      ["add", "Put a card into a thread's queue, or with --start the project's start queue (appends unless --position)"],
      ["move", "Move a queued card to another place"],
      ["remove", "Take a card out of its queue"],
      ["idle-hours", "Per day: hours a ready queue head waited with no work going on, and the repeating reminders sent"],
    ]),
    "queue list": cliCommand({
      summary: "Show an executor thread's queue in order, or with --start the project's start queue and why each card waits",
      options: { thread: THREAD_OPTION, project: PROJECT_OPTION, start: START_OPTION, json: JSON_OPTION },
      constraints: [{ kind: "at-most-one", options: ["thread", "start"] }],
      run: (input, ctx) => guard(async () => {
        const project = input.options.project ? await host.project(input.options.project) : undefined;
        if (input.options.start && !project) throw host.fail("--start needs --project: the start queue belongs to a project");
        const { queues } = input.options.start ? await domain.queueList({ projectId: project!.id, start: true }) : await domain.queueList({ threadId: threadOf(ctx, input.options.thread), ...(project ? { projectId: project.id } : {}) });
        if (input.options.json) return JSON.stringify({ queues });
        if (!queues.length) return input.options.start ? "The start queue is empty." : "The queue is empty.";
        return queues.map((queue) => [queue.kind === "start" ? `Project ${queue.projectId} · start queue` : `Project ${queue.projectId} · thread ${queue.threadId}`, ...queue.entries.map((entry) => `${queue.kind === "start" ? `#${entry.position}` : entry.position === 1 ? "Current" : `#${entry.position}`}  ${entry.key} · ${entry.title} (${entry.status})${entry.waiting ? ` — ${entry.waiting.detail}` : ""}`)].join("\n")).join("\n\n");
      }),
    }),
    "queue add": cliCommand({
      summary: "Put a card into an executor thread's queue, or with --start the project's start queue; the order is yours, nothing starts by itself",
      positionals: [KEY],
      options: { thread: THREAD_OPTION, start: START_OPTION, position: POSITION, project: PROJECT_OPTION, json: JSON_OPTION },
      constraints: [{ kind: "exactly-one", options: ["thread", "start"] }],
      run: (input, ctx) => guard(async () => {
        const task = await host.task(input.positionals["key-or-id"]);
        await checkProject(input.options.project, task);
        const result = await domain.queueAdd({ taskId: task.id, ...(input.options.start ? { start: true } : { threadId: input.options.thread! }), ...(input.options.position ? { position: input.options.position } : {}), actor: actorOf(ctx) });
        return input.options.json ? JSON.stringify(result) : placeText(task.key, result);
      }),
    }),
    "queue move": cliCommand({
      summary: "Move a queued card to another place in its queue",
      positionals: [KEY],
      options: { position: { ...POSITION, required: true }, project: PROJECT_OPTION, json: JSON_OPTION },
      run: (input, ctx) => guard(async () => {
        const task = await host.task(input.positionals["key-or-id"]);
        await checkProject(input.options.project, task);
        const result = await domain.queueMove({ taskId: task.id, position: input.options.position, actor: actorOf(ctx) });
        return input.options.json ? JSON.stringify(result) : placeText(task.key, result);
      }),
    }),
    "queue idle-hours": cliCommand({
      summary: "Per day (UTC): hours a ready queue head waited while no work was going on, and reminders sent; only projects with queueReminderRepeat on measure it",
      options: { project: { ...PROJECT_OPTION, required: true }, days: { type: "integer", min: 1, max: 120, default: 14, description: "How many days back" }, json: JSON_OPTION },
      run: (input) => guard(async () => {
        const project = await host.project(input.options.project);
        const report = await domain.queueIdleReport({ projectId: project.id, days: input.options.days });
        if (input.options.json) return JSON.stringify(report);
        const heads = (day: (typeof report.days)[number]) => Object.entries(day.headHours).map(([queue, hours]) => `${queue} ${hours} h`).join(", ") || "-";
        return [
          report.days.length ? report.days.map((day) => `${day.day}  idle with a ready head ${day.idleReadyHours} h  (heads: ${heads(day)})  reminders ${day.reminders}`).join("\n") : "No idle time was measured in this period.",
          ...(report.digests.length ? ["", "Latest reminders:", ...report.digests.map((digest) => `${digest.createdAt}  ${digest.cause}  ${digest.state}  ${digest.ready.join(", ")}`)] : []),
        ].join("\n");
      }),
    }),
    "working-not-started": host.group("working-not-started", "Reminders to the session that works on a card still in Backlog or Todo; the mode is the project setting workingNotStartedMode (off, measure, remind)", [
      ["report", "Per UTC day: distinct cards and observed card-hours, confirmed reminders and what followed them, and the sampling coverage"],
    ]),
    "working-not-started report": cliCommand({
      summary: "Per UTC day: cards and card-hours worked on while not started (verified executors and inherited parent links apart), confirmed reminders, moves and detaches that followed, and coverage",
      options: { project: { ...PROJECT_OPTION, required: true }, days: { type: "integer", min: 1, max: 120, default: 14, description: "How many days back" }, json: JSON_OPTION },
      run: (input) => guard(async () => {
        const project = await host.project(input.options.project);
        const report = await domain.workingNotStartedReport({ projectId: project.id, days: input.options.days });
        if (input.options.json) return JSON.stringify(report);
        const part = (value: { cards: number; cardHours: number }) => `${value.cards} cards, ${value.cardHours} h`;
        return [
          `Mode: ${report.mode}`,
          ...(report.days.length ? report.days.map((day) => `${day.day}  executors ${part(day.executor)}  parent links ${part(day.parent)}  reminders: executor ${day.reminders.executor.enqueued} queued, ${day.reminders.executor.delivered} delivered, ${day.reminders.executor.withdrawn} withdrawn, ${day.reminders.executor.followedByMove} moved; parent ${day.reminders.parent.enqueued} queued, ${day.reminders.parent.delivered} delivered, ${day.reminders.parent.withdrawn} withdrawn, ${day.reminders.parent.followedByMove} moved, ${day.reminders.parent.followedByDetach} detached  measured only ${day.measured}  sweeps ${day.coverage.sweeps}, unknown reads ${day.coverage.unknownObservations}`) : ["Nothing was measured in this period."]),
          ...(report.recent.length ? ["", "Latest reminders:", ...report.recent.map((row) => `${row.createdAt}  ${row.cause}  ${row.kind}  ${row.key}  ${row.status}  ${row.state}${row.admittedAt ? "  delivered" : ""}${row.withdrawnAt ? "  withdrawn" : ""}${row.followed ? `  followed: ${row.followed}` : ""}${row.withdrawnBecause ? `  withdrawn: ${row.withdrawnBecause}` : ""}`)] : []),
        ].join("\n");
      }),
    }),
    "queue remove": cliCommand({
      summary: "Take a card out of its queue",
      positionals: [KEY],
      options: { project: PROJECT_OPTION, json: JSON_OPTION },
      run: (input, ctx) => guard(async () => {
        const task = await host.task(input.positionals["key-or-id"]);
        await checkProject(input.options.project, task);
        const result = await domain.queueRemove({ taskId: task.id, actor: actorOf(ctx) });
        return input.options.json ? JSON.stringify(result) : `${task.key} left ${result.threadId ? `the queue of ${result.threadId}` : "the start queue"}`;
      }),
    }),
  };
}
