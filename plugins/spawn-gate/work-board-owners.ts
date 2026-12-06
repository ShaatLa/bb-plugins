import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { readLinkedProjectManager } from "./work-board";
import type { BuilderOwnerNotices } from "./work-board-owner-notices";

const threadId = z.string().regex(/^thr_[a-z0-9]+$/);
const projectId = z.string().regex(/^proj_[a-z0-9]+$/);
const toolName = "spawn_gate_owner";
const parameters = z.object({
  operation: z.enum(["set", "remove"]),
  plugin: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, "Use a directory name such as example-plugin, without plugins/ or slashes"),
  ownerThreadId: threadId.optional(),
}).strict();
const localConfig = z.looseObject({
  owners: z.record(z.string(), threadId),
  roles: z.record(z.string(), z.unknown()),
  ownerAudit: z.array(z.unknown()).optional(),
});

function configPath(project: string) {
  return process.env.BB_SPAWN_GATE_WORK_BOARD_CONFIG ??
    join(homedir(), ".bb", "spawn-gate", "work-board", `${project}.json`);
}

function readConfig(path: string) {
  if (!isAbsolute(path)) throw new Error("Use an absolute path for the server-local builder config.");
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("Use a project with readable Work Board builder JSON on the BB server.");
  }
  const parsed = localConfig.safeParse(value);
  if (!parsed.success) throw new Error("Have the owner repair the server-local Work Board builder config.");
  return parsed.data;
}

export function readWorkBoardBuilderConfig(project: string) {
  return readConfig(configPath(project));
}

function replaceConfig(path: string, config: z.infer<typeof localConfig>) {
  const staging = mkdtempSync(join(dirname(path), ".owner-update-"));
  try {
    const file = join(staging, "config.json");
    writeFileSync(file, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
    renameSync(file, path);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export function registerWorkBoardOwnerTool(
  bb: BbPluginApi,
  otherTools: (projectId: string, threadId: string) => string[],
  usesBuilder: (projectId: string) => boolean,
  notices: BuilderOwnerNotices,
) {
  const writes = new Map<string, Promise<unknown>>();
  bb.agents.registerTool({
    name: toolName,
    description: 'Manage one Work Board builder owner from the current Work Board manager thread. Set or replace with {"operation":"set","plugin":"example-plugin","ownerThreadId":"thr_example"}. Remove with {"operation":"remove","plugin":"example-plugin"}.',
    parameters,
    async execute({ operation, plugin, ownerThreadId }, ctx) {
      const project = projectId.safeParse(ctx.projectId);
      const actor = threadId.safeParse(ctx.threadId);
      const error = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });
      if (!project.success || !actor.success || !usesBuilder(project.data)) {
        return error("Use the configured Work Board builder project from its current manager thread.");
      }
      const projectIdValue = project.data;
      const path = configPath(projectIdValue);
      const authorize = async () => {
        const { target } = await readLinkedProjectManager(bb.sdk, projectIdValue, ctx.signal, "builder");
        if (target.id !== actor.data) {
          bb.log.warn(`Work Board owner change refused in ${projectIdValue} for ${actor.data}`);
          throw new Error("Only the current Work Board manager thread can change builder owners.");
        }
      };
      const write = async () => {
        if (operation === "set" && !ownerThreadId) return error("Supply ownerThreadId for set.");
        if (operation === "remove" && ownerThreadId !== undefined) return error("Omit ownerThreadId for remove.");
        await authorize();
        if (ownerThreadId) {
          const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)]);
          const target = await bb.sdk.threads.get({ threadId: ownerThreadId, signal }).catch(() => null);
          if (!target || target.id !== ownerThreadId || target.archivedAt != null || target.deletedAt != null || target.projectId !== projectIdValue) {
            return error("Choose an existing, unarchived owner thread in this BB project.");
          }
        }
        await authorize();
        ctx.signal.throwIfAborted();
        if (!usesBuilder(projectIdValue)) return error("The Work Board builder configuration changed. Retry.");
        const config = readConfig(path);
        const oldOwner = Object.hasOwn(config.owners, plugin) ? config.owners[plugin] : null;
        const newOwner = ownerThreadId ?? null;
        if (oldOwner === newOwner) return JSON.stringify({ changed: false, plugin, ownerThreadId: newOwner });
        const change = { time: new Date().toISOString(), projectId: projectIdValue, actorThreadId: actor.data, plugin, oldOwner, newOwner };
        if (newOwner === null) delete config.owners[plugin];
        else Object.defineProperty(config.owners, plugin, { value: newOwner, enumerable: true, writable: true, configurable: true });
        (config.ownerAudit ??= []).push(change);
        replaceConfig(path, config);
        if (oldOwner) {
          try { notices.clear(projectIdValue, plugin, oldOwner); }
          catch { bb.log.warn("Could not close the Spawn Gate builder owner notice"); }
        }
        bb.log.info(`Work Board owner changed ${JSON.stringify(change)}`);
        return JSON.stringify({ changed: true, ...change });
      };
      const next = (writes.get(projectIdValue) ?? Promise.resolve()).catch(() => {}).then(write);
      writes.set(projectIdValue, next);
      try {
        return await next;
      } catch (cause) {
        return error(cause instanceof Error ? cause.message : "Could not save the Work Board builder owner.");
      } finally {
        if (writes.get(projectIdValue) === next) writes.delete(projectIdValue);
      }
    },
  });
  bb.agents.configure(({ project, thread }) => {
    const tools = otherTools(project.id, thread.id);
    const selection = { skills: ["spawn-gate"], tools };
    if (!projectId.safeParse(project.id).success || !usesBuilder(project.id)) return selection;
    try {
      readWorkBoardBuilderConfig(project.id);
      tools.push(toolName);
    } catch {
      // Builder configuration is optional for projects.
    }
    return selection;
  });
}
