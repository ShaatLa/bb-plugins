import { expect, it } from "vitest";
import { evaluateOverlaps, prepareOverlaps } from "./overlap";
import { prLinkSchema, prSnapshotSchema } from "../shared/git-sync";

it("finds the files shared with renamed and removed paths only across distinct tasks and PRs", () => {
  const entry = (taskId: string, number: number, files: unknown[]) => ({ taskId, taskKey: `ABC-${number}`, link: prLinkSchema.parse({ taskId: taskId.padStart(26, "0"), repository: "org/repo", number, url: `https://github.com/org/repo/pull/${number}`, source: "manual", confirmed: true, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }), snapshot: prSnapshotSchema.parse({ repository: "org/repo", number, remoteId: "id", url: `https://github.com/org/repo/pull/${number}`, title: "test", state: "open", headSha: "a".repeat(40), mergeSha: null, mergedAt: null, baseBranch: "main", updatedAt: "2026-01-01", observedAt: "2026-01-01T00:00:00.000Z", checks: [], requirementsKnown: false, ci: "no_checks", mergeState: null, mergeable: null, review: null, unresolvedThreads: null, coverage: [], files: { entries: files, truncated: false } }) });
  const a = entry("1", 1, [{ filename: "migrations/1.sql", status: "added" }, { filename: "docs/a.json", status: "modified" }]);
  const b = entry("2", 2, [{ filename: "migrations/2.sql", status: "renamed", previous_filename: "old.sql" }, { filename: "docs/a.json", status: "removed" }]);
  const same = entry("1", 3, [{ filename: "docs/a.json", status: "modified" }]);
  expect(evaluateOverlaps([a, b, same], "1")).toEqual(expect.arrayContaining([expect.objectContaining({ otherTaskKey: "ABC-2", files: ["docs/a.json"] })]));
  expect(evaluateOverlaps([a, same], "1")).toEqual([]);
});

it.each([50, 200])("prepares filenames once for %i snapshots across task batches", (count) => {
  let reads = 0;
  const entries = Array.from({ length: count }, (_, i) => ({
    taskId: String(i), taskKey: `ABC-${i}`,
    link: { repository: "org/repo", number: i } as any,
    snapshot: { files: { entries: [{ get filename() { reads++; return `file-${i}`; }, status: "modified" }] } } as any,
  }));
  const evaluate = prepareOverlaps(entries);
  for (const entry of entries) evaluate(entry.taskId);
  for (const entry of entries) evaluate(entry.taskId);
  expect(reads).toBe(count);
});
