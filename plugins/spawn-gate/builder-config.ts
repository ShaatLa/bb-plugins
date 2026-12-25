// The bundled Work Board builder's server-local config, as `examples/work-board/build.py` reads it.
import { chmodSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const builderConfigPath = (projectId: string) =>
  process.env.BB_SPAWN_GATE_WORK_BOARD_CONFIG ?? join(homedir(), ".bb", "spawn-gate", "work-board", `${projectId}.json`);

/** Work Board's role for the builder's discovery work is scout; every other key is the same in both. */
export const toCatalogKey = (builderKey: string) => builderKey === "discovery" ? "scout" : builderKey;
export const toBuilderKey = (catalogKey: string) => catalogKey === "scout" ? "discovery" : catalogKey;

export type BuilderModel = { providerId: string; model: string; reasoningLevel?: string };
export type BuilderConfig = { roles: Record<string, BuilderModel[]>; roleRules?: Record<string, unknown> } & Record<string, unknown>;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Null when there is no file; a file that is not a builder config throws. */
export function readBuilderConfig(projectId: string): { path: string; text: string; config: BuilderConfig } | null {
  const path = builderConfigPath(projectId);
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`The builder config ${path} cannot be read.`);
  }
  let config: unknown;
  try { config = JSON.parse(text); } catch { throw new Error(`The builder config ${path} is not valid JSON.`); }
  if (!isObject(config) || !isObject(config.roles) || (config.roleRules !== undefined && !isObject(config.roleRules))) {
    throw new Error(`The builder config ${path} has no roles object or an invalid roleRules object.`);
  }
  return { path, text, config: config as BuilderConfig };
}

/** Replaces the file in one step, keeping its mode; a linked config stays linked. */
export function writeBuilderConfig(path: string, text: string) {
  const target = realpathSync(path);
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  chmodSync(temp, statSync(target).mode);
  renameSync(temp, target);
}
