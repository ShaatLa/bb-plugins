// Lets a case answer for the own rules source, so it needs no Git origin. Each test file that uses it mocks
// `./rules-core` with `rulesCoreWithAnswer`.
import { vi } from "vitest";
import type * as core from "./rules-core";

export const ownSource = { answer: undefined as undefined | ((projectId: string, sync: boolean) => unknown) };

/** The settings that turn the own source on for a clone. */
export const ownSettings = (clonePath: string) =>
  ({ sourceClonePath: clonePath, sourceBranch: "main", sourceRootFile: "ROOT.md", sourceEnabled: true });

export async function rulesCoreWithAnswer(original: () => Promise<unknown>) {
  const actual = await original() as typeof core;
  return { ...actual, sourceGet: vi.fn(async (...args: Parameters<typeof core.sourceGet>) =>
    ownSource.answer ? ownSource.answer(args[0], args[3]?.sync === true) as core.SourceResult : actual.sourceGet(...args)) };
}
