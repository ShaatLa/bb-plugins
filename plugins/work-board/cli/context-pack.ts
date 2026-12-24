import { cliCommand, PluginCliError, type PluginCliContext } from "@get-bb/plugin-sdk";
import { dirname, join, resolve } from "node:path";
import { validatePack, type ContextPack } from "../context-pack/contract";
import type { PlanCliDeps } from "./plan";

/** The first folder at or above `from` with a `.git`, a folder in a clone and a file in a worktree; `from` itself outside a repository. */
async function repositoryRoot(read: (path: string) => Promise<unknown>, from: string): Promise<string> {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    if (await read(join(dir, ".git", "HEAD")).catch(() => read(join(dir, ".git"))).then(() => true, () => false)) return dir;
    if (dir === dirname(dir)) return resolve(from);
  }
}

/** The pack's file paths, relative to the repository root, that are not files in the caller's working copy: its environment's, or the one of the invoking directory. */
async function missingFiles(bb: PlanCliDeps["bb"], ctx: PluginCliContext, hostId: string | undefined, pack: ContextPack, isMissing: (error: unknown) => boolean): Promise<string[]> {
  const environmentId = ctx.threadId ? (await bb.sdk.threads.get({ threadId: ctx.threadId })).environmentId : null;
  const environment = environmentId ? await bb.sdk.environments.get({ environmentId }) : null;
  const read = (path: string) => bb.sdk.files.read({ ...(hostId ? { hostId } : {}), path });
  const root = await repositoryRoot(read, environment?.path && environment.hostId === hostId ? environment.path : ctx.cwd ?? process.cwd());
  const paths = [...new Set(pack.files.flatMap((file) => [file.path, ...file.contracts.flatMap((contract) => contract.consumers.map((consumer) => consumer.path))]))];
  const missing = await Promise.all(paths.map((path) => read(resolve(root, path))
    .then(() => null, (error: unknown) => { if (isMissing(error)) return path; throw error; })));
  return missing.filter((path) => path !== null);
}

export function contextPackCommands(deps: PlanCliDeps, isMissing: (error: unknown) => boolean) {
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
      const pack = validatePack(JSON.parse(text ?? ""));
      const missing = await missingFiles(bb, ctx, hostId, pack, isMissing);
      if (missing.length) throw new PluginCliError(`Context Pack not saved: not in the working copy: ${missing.join(", ")}`, { code: "context_pack_missing_files" });
      const result = await domain.saveContextPack({ taskId: task.id, pack, author: author(ctx) });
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
