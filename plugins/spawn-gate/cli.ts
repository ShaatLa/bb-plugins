import { isCardAdmissionRefusal, isCardParentRefusal, StartRefusal } from "./refusal";
import { parseArgs } from "node:util";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { LaunchActivity } from "./launch-activity";
import type { createMetrics, CardReport } from "./metrics";
import { roleName } from "./card";
import { findSessionsByRole } from "./session-roles";
import { checkText, sourceText, type RulesSource } from "./rules-source";
import { builderEnvironment, type createStart } from "./start";
import { cardKey, readCard, showWorkBoardCard } from "./work-board";

function oneSelection(flag: string, values?: string[]) {
  if (values && values.length > 1) throw new Error(`Pass ${flag} only once`);
  return values?.[0];
}

/** The launch parameters of one successful dry run. A null value is one the result does not set. */
export function summarizeDryRun(run: Extract<Awaited<ReturnType<ReturnType<typeof createStart>>>, { dryRun: true }>) {
  const { brief, spawn, requiresHeavyLease } = run.build;
  const environment = spawn.environment;
  return {
    dryRun: true as const, sourceCommit: run.sourceCommit,
    provider: spawn.providerId ?? null, model: spawn.model ?? null, reasoningLevel: spawn.reasoningLevel ?? null,
    explicitHostId: run.hostId ?? null,
    environment: environment?.type ?? null, workspace: environment?.type === "host" ? environment.workspace.type : null,
    builderRequiresHeavyLease: requiresHeavyLease ?? null, briefBytes: Buffer.byteLength(brief),
  };
}

export function registerGateCli(bb: BbPluginApi, { start, activity, clearOpenSpawns, report, cardReport, configGet, configSet, readInstructions, checkSource, getSource }: {
  start: ReturnType<typeof createStart>;
  activity: (projectId: string, windowMs: number) => Promise<ReturnType<LaunchActivity["read"]>>;
  clearOpenSpawns: (projectId: string, callerThreadId: string | undefined) => Promise<{ projectId: string; cleared: number; spawnedAt: string[] }>;
  report: Awaited<ReturnType<typeof createMetrics>>["report"];
  cardReport: (input: Parameters<Awaited<ReturnType<typeof createMetrics>>["cardReport"]>[0]) => Promise<CardReport>;
  configGet: (input: unknown) => Promise<unknown>;
  configSet: (input: unknown) => Promise<unknown>;
  readInstructions: (projectId: string, signal?: AbortSignal) => Promise<{ instruction: string; sourceBranch?: string; sourceCommit?: string }>;
  checkSource: (projectId: string) => ReturnType<RulesSource["report"]>;
  getSource: RulesSource["get"];
}) {
  const usage = "bb agent-spawn-gate start [--project <id>] [--parent-thread <id>] [--machine <id-or-name>] [--requires-heavy-lease] [--dry-run [--summary]] -- <builder args...>";
  const activityUsage = [
    "bb agent-spawn-gate activity [--project <id>] [--since 5m] [--json]",
    "bb agent-spawn-gate activity clear [--project <id>]",
  ].join("\n");
  const sessionsUsage = "bb agent-spawn-gate sessions [--project <id>] --card <key> --role <role>";
  const reportUsage = "bb agent-spawn-gate report [--project <id>] [--card <key> | --events] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--json]";
  const instructionsUsage = "bb agent-spawn-gate instructions [--project <id>] [--json]";
  const checkUsage = "bb agent-spawn-gate check [--project <id>] [--json]";
  const sourceUsage = "bb agent-spawn-gate source [--project <id>] [--sync] [--json]";
  const configUsage = [
    "bb agent-spawn-gate config get [<key>] [--project <id>]",
    "bb agent-spawn-gate config set <key> <value> [--project <id>]",
  ].join("\n");
  const help = {
    start: [
      usage,
      "Script mode only. Omitted project and parent use the current thread context. Pass each selector once.",
      "Use --dry-run before -- to run the builder without minting or spawning. Builder args follow --.",
      "Add --summary to --dry-run to print only the source commit, provider, model, reasoning level, explicit host, environment and workspace types, the builder's heavy lease requirement and the brief's size in UTF-8 bytes; null means not set. Omit it to read the brief and its provider selection note, the title, permission mode or base branch. A dry run does not guarantee a later start.",
      "Use --machine to override the project's execution machine. Use --requires-heavy-lease if the child will need a heavy Slots lease.",
      "Example: bb agent-spawn-gate start --project proj_example --parent-thread thr_example --dry-run -- --card EXA-1",
      "Example: bb agent-spawn-gate start --dry-run --summary --json -- --card EXA-1 --role impl",
    ].join("\n"),
    activity: [
      activityUsage,
      "Print one JSON object: is a session start queued, running or recently confirmed in the project. --since takes <n>s, <n>m or <n>h and defaults to 5m. Omitted project uses the current one.",
      "state is busy (a start is queued or running, or Spawn Gate's own threads.spawn returned a thread inside the window), unknown or idle. reason names the first cause.",
      "unknown: history_incomplete (the plugin was activated inside the window), external_dispatch (the gate let a first dispatch proceed, which confirms no session), open_spawn (a spawn threw or has not returned its thread; oldestOpenSpawnAt gives the oldest one, and activity clear removes those that no longer run), unused_admission (gate enabled and a minted admission is unexpired and unused), observation_failed (activity could not be recorded or read).",
      "Limits: history starts at each plugin activation. mint alone and a separate external spawn are never confirmed. With the gate off, a spawn outside Spawn Gate's start paths is seen only at its first dispatch. idle describes the moment of the request: it locks, grants and installs nothing.",
      "activity clear removes the project's open spawns that have thrown or were cut off by a plugin reload, keeps those still running in this activation and prints the number removed and their times.",
      "Check before clearing: no session was created in the project after oldestOpenSpawnAt, or the created one is already running.",
      "Example: bb agent-spawn-gate activity --project proj_example --since 5m --json",
    ].join("\n"),
    sessions: [sessionsUsage, "List Work Board sessions attached with the exact role. For lead, return the current assignment."].join("\n"),
    report: [
      reportUsage,
      "Reads all projects unless --project is passed. Dates are inclusive UTC, defaulting to seven days ending at --to (today if omitted). --events includes individual refusals, provider pace fallbacks, pinned overrides and pace notices and candidate selections.",
      "--card prints a short summary for one card of --project, or of the current project: failed starts by reason and the repeated reasons, selected and held provider decisions, and the project's totals. incomplete names gaps: raw_events_expired and totals_expired (the window is old enough that retention may have removed rows), coverage_started_later, details_differ_from_totals (observed mismatch). No record is not proof of success.",
      "Example: bb agent-spawn-gate report --project proj_example --from 2025-01-01 --to 2025-01-07 --events",
      "Example: bb agent-spawn-gate report --project proj_example --card EXA-1 --from 2025-01-01 --to 2025-01-07 --json",
    ].join("\n"),
    instructions: [instructionsUsage, "Read current launch instructions for an Instruction-mode project."].join("\n"),
    check: [checkUsage, "Show the state of the project's own rules source, the skills selectable now and each skipped skill with its reason. Works before sourceEnabled is on."].join("\n"),
    source: [sourceUsage, "Show the launch source that source.get returns: clone, branch, verified origin tip and state. --sync first fast-forwards a clean clone that is behind (needs sourceAllowSync). With sourceEnabled off, the state is disabled or not_configured."].join("\n"),
    config: [
      configUsage,
      "Omitting --project uses the current project. Pass it once. Read or change one field at a time.",
      "Fields: enabled (true|false), method (script|instruction|card), script (repository-relative path), templateFile (clone-relative brief template for card mode), remote (HTTPS or SSH Git remote, empty to use the project remote), branch (Git branch name, empty to use the remote default), instruction (legacy text), instructionFile (clone-relative path with a rules source), ttlMinutes (integer 1–60), sourceEnabled (true|false, Spawn Gate supplies root rules, skills and launch source itself), sourceClonePath (absolute path of a local Git clone), sourceBranch, sourceRootFile (clone-relative, at most 4,096 characters), sourceSkillsDir (clone-relative, default .bb/skills), sourceAllowSync (true|false), rolesEnabled (true|false, add configured role files to card session instructions), roleWrites (true|false, let the Spawn Gate page add, edit and delete roles), rolePushAccount (gh account that fetches and pushes the rules folder, empty for Git's own credentials), roleFiles.<role> (clone-relative path, empty to remove; read all with config get roleFiles), modelTiers.<tier> (<providerId>/<modelId> or JSON array of targets listed by bb provider models, empty to remove; read all with config get modelTiers).",
      "Field machine accepts an enrolled machine ID or an unambiguous name. Set it to an empty string to restore normal placement.",
      "Example: bb agent-spawn-gate config set ttlMinutes 15 --project proj_example",
    ].join("\n"),
  };
  bb.cli.register({ name: "agent-spawn-gate", summary: "Start children with admission, configure projects, and report gate activity", rendersHelp: true,
    commands: [
      { name: "start", summary: "Refresh the builder, validate its JSON, mint and start", usage },
      { name: "activity", summary: "Show whether a session start is in progress or recently confirmed, or clear failed spawns", usage: activityUsage },
      { name: "sessions", summary: "Find Work Board card sessions by attachment role", usage: sessionsUsage },
      { name: "report", summary: "Report gate activity over an inclusive UTC date window", usage: reportUsage },
      { name: "instructions", summary: "Read the current launch instructions", usage: instructionsUsage },
      { name: "check", summary: "Check the project's own rules source", usage: checkUsage },
      { name: "source", summary: "Show the launch source", usage: sourceUsage },
      { name: "config", summary: "Read or change per-project settings", usage: configUsage },
    ],
    async run(argv, ctx) {
      try {
        const separator = argv.indexOf("--");
        const options = argv.slice(1, separator < 0 ? undefined : separator);
        if (!argv.length || argv[0] === "--help" || options.includes("--help")) {
          const command = argv[0];
          const stdout = command && Object.hasOwn(help, command)
            ? help[command as keyof typeof help] : [usage, activityUsage, sessionsUsage, reportUsage, instructionsUsage, checkUsage, sourceUsage, configUsage].join("\n");
          return { exitCode: 0, stdout };
        }
        if (argv[0] === "activity" && argv[1] === "clear") {
          const { values } = parseArgs({ args: argv.slice(2), options: {
            project: { type: "string", multiple: true }, json: { type: "boolean" },
          } });
          const projectId = oneSelection("--project", values.project) ?? ctx.projectId;
          if (!projectId) throw new Error("Supply --project when no bb project context is available");
          return { exitCode: 0, stdout: JSON.stringify(await clearOpenSpawns(projectId, ctx.threadId)) };
        }
        if (argv[0] === "activity") {
          const { values } = parseArgs({ args: argv.slice(1), options: {
            project: { type: "string", multiple: true }, since: { type: "string", multiple: true }, json: { type: "boolean" },
          } });
          const projectId = oneSelection("--project", values.project) ?? ctx.projectId;
          if (!projectId) throw new Error("Supply --project when no bb project context is available");
          const window = /^([1-9]\d{0,5})([smh])$/.exec(oneSelection("--since", values.since) ?? "5m");
          if (!window) throw new Error("Set --since to a positive duration such as 90s, 5m or 2h");
          const result = await activity(projectId, Number(window[1]) * { s: 1_000, m: 60_000, h: 3_600_000 }[window[2] as "s" | "m" | "h"]);
          return { exitCode: 0, stdout: JSON.stringify(result) };
        }
        if (argv[0] === "instructions") {
          const { values } = parseArgs({ args: argv.slice(1), options: {
            project: { type: "string", multiple: true }, json: { type: "boolean" },
          } });
          const projectId = oneSelection("--project", values.project) ?? ctx.projectId;
          if (!projectId) throw new Error("Supply --project when no bb project context is available");
          const result = await readInstructions(projectId, ctx.signal);
          return { exitCode: 0, stdout: values.json ? JSON.stringify(result) : result.instruction };
        }
        if (argv[0] === "check" || argv[0] === "source") {
          const { values } = parseArgs({ args: argv.slice(1), options: {
            project: { type: "string", multiple: true }, json: { type: "boolean" }, ...(argv[0] === "source" ? { sync: { type: "boolean" as const } } : {}),
          } });
          const projectId = oneSelection("--project", values.project) ?? ctx.projectId;
          if (!projectId) throw new Error("Supply --project when no bb project context is available");
          if (argv[0] === "check") {
            const result = checkSource(projectId);
            return { exitCode: 0, stdout: values.json ? JSON.stringify(result) : checkText(result) };
          }
          const result = await getSource({ projectId, sync: "sync" in values && values.sync === true });
          return { exitCode: 0, stdout: values.json ? JSON.stringify(result) : sourceText(result) };
        }
        if (argv[0] === "sessions") {
          const { values } = parseArgs({ args: argv.slice(1), options: {
            project: { type: "string", multiple: true }, card: { type: "string", multiple: true }, role: { type: "string", multiple: true },
          } });
          const projectId = oneSelection("--project", values.project) ?? ctx.projectId;
          const key = cardKey.safeParse(oneSelection("--card", values.card));
          const role = roleName.safeParse(oneSelection("--role", values.role));
          if (!projectId || !key.success || !role.success) throw new Error(sessionsUsage);
          const signal = ctx.signal ?? new AbortController().signal;
          const env = await builderEnvironment();
          const card = readCard(await showWorkBoardCard(env, key.data, signal), key.data, projectId);
          const sessions = await findSessionsByRole(bb.sdk, card, role.data, signal);
          return { exitCode: 0, stdout: JSON.stringify(sessions) };
        }
        if (argv[0] === "report") {
          const { values } = parseArgs({ args: argv.slice(1), options: {
            project: { type: "string", multiple: true }, card: { type: "string", multiple: true }, from: { type: "string" }, to: { type: "string" }, events: { type: "boolean" }, json: { type: "boolean" },
          } });
          const card = oneSelection("--card", values.card);
          if (card !== undefined) {
            const projectId = oneSelection("--project", values.project) ?? ctx.projectId;
            if (!projectId) throw new Error("Supply --project when no bb project context is available");
            if (!cardKey.safeParse(card).success) throw new Error("Set --card to a card key such as EXA-1");
            if (values.events) throw new Error("Pass either --card or --events");
            return { exitCode: 0, stdout: JSON.stringify(await cardReport({ projectId, card, from: values.from, to: values.to })) };
          }
          const result = await report({ projectId: oneSelection("--project", values.project), from: values.from, to: values.to, events: values.events });
          return { exitCode: 0, stdout: JSON.stringify(result) };
        }
        if (argv[0] === "config") {
          const { values, positionals } = parseArgs({ args: argv.slice(1), allowPositionals: true, options: {
            project: { type: "string", multiple: true }, json: { type: "boolean" },
          } });
          const [action, key, rawValue] = positionals;
          const projectId = oneSelection("--project", values.project) ?? ctx.projectId;
          if (!projectId) throw new Error("Supply --project when no bb project context is available");
          if (action === "get" && positionals.length <= 2) {
            return { exitCode: 0, stdout: JSON.stringify(await configGet({ projectId, key })) };
          }
          if (action === "set" && positionals.length === 3) {
            const flag = key === "enabled" || key === "sourceEnabled" || key === "sourceAllowSync" || key === "rolesEnabled" || key === "roleWrites";
            if (flag && rawValue !== "true" && rawValue !== "false") throw new Error(`Set ${key} to true or false`);
            if (key === "ttlMinutes" && !/^(?:[1-9]|[1-5][0-9]|60)$/.test(rawValue)) throw new Error("Set ttlMinutes to a whole number from 1 to 60");
            const value = flag ? rawValue === "true" : key === "ttlMinutes" ? Number(rawValue) : key.startsWith("modelTiers.") && rawValue.trimStart().startsWith("[") ? JSON.parse(rawValue) : rawValue;
            return { exitCode: 0, stdout: JSON.stringify(await configSet({ projectId, key, value })) };
          }
          throw new Error(configUsage);
        }
        if (argv[0] !== "start") throw new Error(`Unknown command. ${usage}`);
        const { values } = parseArgs({ args: options, options: {
          project: { type: "string", multiple: true },
          "parent-thread": { type: "string", multiple: true },
          machine: { type: "string", multiple: true },
          "requires-heavy-lease": { type: "boolean" },
          "dry-run": { type: "boolean" },
          summary: { type: "boolean" },
          json: { type: "boolean" },
        } });
        if (values.summary && !values["dry-run"]) throw new Error("--summary needs --dry-run. Nothing was started.");
        const projectId = oneSelection("--project", values.project) ?? ctx.projectId;
        const parentThreadId = oneSelection("--parent-thread", values["parent-thread"]) ?? ctx.threadId;
        if (!projectId || !parentThreadId) throw new Error("Supply --project and --parent-thread for a parent in that project");
        const args = separator < 0 ? [] : argv.slice(separator + 1);
        const builderSeparator = args.indexOf("--");
        if (args.slice(0, builderSeparator < 0 ? undefined : builderSeparator).includes("--dry-run")) {
          throw new Error("Put --dry-run before the first -- to validate without launching");
        }
        const result = await start({
          projectId, parentThreadId, args, dryRun: values["dry-run"],
          machine: oneSelection("--machine", values.machine), requiresHeavyLease: values["requires-heavy-lease"],
        }, ctx.signal, false, ctx.threadId).catch(error => {
          if (values.json && error instanceof StartRefusal && (error.reasonCode.startsWith("project_active_card_") || ["provider_not_ready", "capacity_unavailable"].includes(error.reasonCode) || isCardParentRefusal(error) || isCardAdmissionRefusal(error))) {
            return { exitCode: 1 as const, stdout: JSON.stringify({ outcome: "refused", reasonCode: error.reasonCode,
              retryable: error.retryable, message: error.message }) };
          }
          throw error;
        });
        if ("exitCode" in result) return result;
        return { exitCode: 0, stdout: JSON.stringify(values.summary && result.dryRun ? summarizeDryRun(result) : result) };
      } catch (error) { return { exitCode: 1, stderr: error instanceof Error ? error.message : String(error) }; }
    },
  });
}
