import { afterEach, expect, it } from "vitest";
import { setup } from "../attention/fixtures";
import { prIdentity, prSnapshotSchema } from "../shared/git-sync";
import { captureStatements } from "../test-capture";
import { createGitSyncStore } from "./store";

const fixtures: ReturnType<typeof setup>[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

/** Two projects whose cards link the same PR identity. */
async function twoProjects() {
  const f = setup();
  fixtures.push(f);
  const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "red" });
  const own = f.card("Own", "in_review");
  const foreign = f.store.tasks.createTask({ projectId: other.id, title: "Foreign", status: "in_review" });
  const git = createGitSyncStore(f.db);
  const now = new Date().toISOString();
  const mk = (taskId: string) => git.saveLink({ taskId, provider: "github", host: "github.com", repository: "org/repo", number: 7, url: "https://github.com/org/repo/pull/7", remoteId: "7", role: "delivers", part: null, source: "manual", confirmed: true, excluded: false, createdAt: now, updatedAt: now });
  const ownLink = mk(own.id);
  mk(foreign.id);
  const snapshot = (repository = "org/repo") => prSnapshotSchema.parse({ repository, number: 7, remoteId: "7", url: `https://github.com/${repository}/pull/7`, title: "t", state: "open", headSha: "a".repeat(40), mergeSha: null, mergedAt: null, baseBranch: "main", updatedAt: "2026-01-01", observedAt: now, checks: [], requirementsKnown: false, ci: "no_checks", mergeState: null, mergeable: null, review: null, unresolvedThreads: null, coverage: [] });
  return { f, git, own, foreign, ownLink, snapshot };
}

it("a repository rename rewrites only the link payloads of the snapshot's own project", async () => {
  const { f, git, own, foreign, ownLink, snapshot } = await twoProjects();
  git.saveSnapshot(f.tracker.id, ownLink, snapshot("org/renamed"));
  const repositories = (task: { id: string; projectId: string }) => git.linksForProject(task.projectId).filter((link) => link.taskId === task.id).map((link) => link.repository);
  expect(repositories(own)).toEqual(["org/renamed"]);
  expect(repositories(foreign)).toEqual(["org/repo"]);
});

it("serves each identity-first lookup from the identity index", async () => {
  const { f, git, ownLink, snapshot } = await twoProjects();
  const capture = captureStatements(f.db);
  // The reverse lookups are the SELECTs on task_pr_links that are not the observation read.
  const lookups = () => capture.take().filter((call) => /^\s*SELECT/.test(call.sql) && /task_pr_links/.test(call.sql) && !/git_pr_snapshots/.test(call.sql));
  try {
    git.saveSnapshot(f.tracker.id, ownLink, snapshot());
    const written = lookups();
    expect(written.map((call) => call.sql.match(/^\s*SELECT l\.(\w+)/)?.[1])).toEqual(["payload"]);
    for (const call of written) expect(capture.plan(call)).toMatch(/SEARCH l USING (COVERING )?INDEX idx_task_pr_links_identity \(identity=\?\)/);
  } finally { capture.restore(); }
});
