import { z } from "zod";

export function isRelativeProcessPath(path: string, isAbsolute: (path: string) => boolean) {
  return path.trim().length > 0 && !isAbsolute(path) && !/[\\\u0000]/.test(path) &&
    path.split("/").every(part => part && part !== "." && part !== ".." && part !== ".git");
}

/** A gh account login, or empty. Enterprise managed users have `_` before the organization's short code. */
export const ghAccountPattern = /^[A-Za-z0-9_-]{0,39}$/;

export function textConfigSchemas(isAbsolute: (path: string) => boolean, isRelative: (path: string) => boolean) {
  const relativePath = z.string().min(1).max(500)
    .refine(path => !isAbsolute(path) && !path.split(/[\\/]/).includes(".."), "must be a relative path without ..");

  return {
    clonePath: z.string().min(1).max(1000).refine(path => !isRelative(path), "must be an absolute path"),
    branch: z.string().regex(/^[A-Za-z0-9._][A-Za-z0-9._/-]{0,200}$/, "must be a plain branch name"),
    rootFile: relativePath,
    skillsDir: relativePath,
    account: z.string().regex(ghAccountPattern, "must be a gh account name"),
    roleFile: z.string().min(1).max(500).refine(path => isRelativeProcessPath(path, isAbsolute), "must be a file path relative to the folder"),
  };
}

export type TextConfigKey = keyof ReturnType<typeof textConfigSchemas>;
