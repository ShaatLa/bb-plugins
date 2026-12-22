import { cliCommand, PluginCliError, type PluginCliContext } from "@get-bb/plugin-sdk";
import type { PlanCliDeps } from "./plan";

export function contextPackCommands(deps: PlanCliDeps) {
  const { domain, guard, resolveTask, bb, resolveClientHostId, readTextOption, taskAuthor } = deps;
  const author = (ctx: PluginCliContext) => {
    const threadId = ctx.threadId ?? process.env.BB_THREAD_ID ?? null;
    return { kind: threadId ? "agent" as const : "person" as const, threadId, name: taskAuthor(ctx) };
  };
  return {
    "context-pack": cliCommand({ summary: "Versioned structured code facts for a card", description: "Subcommands: set KEY --file PATH; show KEY [--version N]; list KEY", positionals: [{ name: "subcommand", description: "set, show or list", variadic: true }], run(input) { if (!input.positionals.subcommand.length) return { exitCode: 1, stdout: input.help }; throw new PluginCliError("Unknown context-pack command"); } }),
    "context-pack set": cliCommand({ summary: "Save a new Context Pack from a JSON file", positionals: [deps.keyPositional], options: { file: { type: "string", required: true, description: "JSON file" }, machine: deps.machineOption, json: deps.jsonOption }, run(input, ctx) { return guard(async () => {
      const task = await resolveTask(domain, input.positionals["key-or-id"]);
      const hostId = await resolveClientHostId(bb, domain, input.options.machine, ctx);
      const text = await readTextOption(bb, ctx, hostId, undefined, input.options.file);
      const result = await domain.saveContextPack({ taskId: task.id, pack: JSON.parse(text ?? ""), author: author(ctx) });
      return input.options.json ? JSON.stringify(result) : `Saved ${task.key} Context Pack v${result.contextPack.version}`;
    }); } }),
    "context-pack show": cliCommand({ summary: "Show a Context Pack version", positionals: [deps.keyPositional], options: { version: { type: "integer", min: 1, max: 1000000, description: "Version (default latest)" }, json: deps.jsonOption }, run(input) { return guard(async () => {
      const task = await resolveTask(domain, input.positionals["key-or-id"]);
      return JSON.stringify(await domain.getContextPack({ taskId: task.id, version: input.options.version }));
    }); } }),
    "context-pack list": cliCommand({ summary: "List Context Pack versions", positionals: [deps.keyPositional], options: { json: deps.jsonOption }, run(input) { return guard(async () => {
      const task = await resolveTask(domain, input.positionals["key-or-id"]);
      return JSON.stringify(await domain.listContextPacks({ taskId: task.id }));
    }); } }),
  };
}
