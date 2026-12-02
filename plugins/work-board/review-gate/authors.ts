import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/**
 * Where a thread's authorship of a PR comes from. Sharing a checkout or environment of the PR is never evidence.
 * - `baseline`: the PR's first explicit owner (the thread that opened it), kept once per project and PR even after relink, unlink or handover.
 * - `owner`: the explicit owner a non-excluded link has now; read live, so correcting a mistaken routing owner removes it.
 * - `declared`: a thread's own declaration through the native tool; durable.
 * Rows of `pr_author_evidence` (baseline and declared) are only added. Keyed by project and canonical PR identity.
 */
export type PrAuthorSource = "baseline" | "owner" | "declared";

/** Claims the baseline owner of the link's PR if none is recorded for its project yet; atomic with the link write. A later owner never adds one. */
export function captureBaselineOwner(db: Database, taskId: string, identity: string, threadId: string): void {
  db.prepare<[string, string, string, string, string]>(
    `INSERT INTO pr_author_evidence(project_id, identity, thread_id, source, actor, at)
     SELECT t.project_id, ?, ?, 'baseline', NULL, ? FROM tasks t WHERE t.id=?
       AND NOT EXISTS (SELECT 1 FROM pr_author_evidence e WHERE e.project_id=t.project_id AND e.identity=? AND e.source='baseline')`,
  ).run(identity, threadId, new Date().toISOString(), taskId, identity);
}

/** A thread declaring itself a contributor; returns whether it was new. */
export function declarePrContributor(db: Database, projectId: string, identity: string, threadId: string): boolean {
  return db.prepare<[string, string, string, string, string]>(
    "INSERT OR IGNORE INTO pr_author_evidence(project_id, identity, thread_id, source, actor, at) VALUES (?, ?, ?, 'declared', ?, ?)",
  ).run(projectId, identity, threadId, threadId, new Date().toISOString()).changes > 0;
}

/** The explicit owners that non-excluded links to the PR have now, in this project; a malformed id is skipped. */
export function currentPrOwners(db: Database, projectId: string, identity: string): string[] {
  return db.prepare<[string, string], { owner: string }>(
    `SELECT DISTINCT l.owner FROM (SELECT task_id, CASE WHEN json_valid(payload) THEN json_extract(payload,'$.ownerThreadId') END AS owner,
       CASE WHEN json_valid(payload) THEN COALESCE(json_extract(payload,'$.excluded'),0) END AS excluded FROM task_pr_links WHERE identity=?) l
     JOIN tasks t ON t.id=l.task_id WHERE t.project_id=? AND l.excluded=0 AND typeof(l.owner)='text' AND l.owner GLOB 'thr_*' ORDER BY l.owner`,
  ).all(identity, projectId).map((row) => row.owner);
}

/** Every thread with durable or current evidence for the PR, each with the first source that names it. */
export function recordedPrAuthors(db: Database, projectId: string, identity: string): { thread: string; source: PrAuthorSource }[] {
  const found = new Map<string, PrAuthorSource>();
  for (const row of db.prepare<[string, string], { thread_id: string; source: PrAuthorSource }>(
    "SELECT thread_id, source FROM pr_author_evidence WHERE project_id=? AND identity=? ORDER BY source, thread_id",
  ).all(projectId, identity)) if (!found.has(row.thread_id)) found.set(row.thread_id, row.source);
  for (const owner of currentPrOwners(db, projectId, identity)) if (!found.has(owner)) found.set(owner, "owner");
  return [...found].map(([thread, source]) => ({ thread, source }));
}

/** A card family moving to another tracker takes the durable evidence of the PRs it links, unioned with what the destination already has. */
export function copyPrEvidence(db: Database, fromProjectId: string, toProjectId: string, taskIds: readonly string[]): void {
  if (fromProjectId === toProjectId || !taskIds.length) return;
  db.prepare<[string, string, string]>(
    `INSERT OR IGNORE INTO pr_author_evidence(project_id, identity, thread_id, source, actor, at)
     SELECT ?, identity, thread_id, source, actor, at FROM pr_author_evidence WHERE project_id=? AND identity IN (
       SELECT identity FROM task_pr_links WHERE task_id IN (SELECT value FROM json_each(?))
         AND COALESCE(CASE WHEN json_valid(payload) THEN json_extract(payload,'$.excluded') END,0)=0)`,
  ).run(toProjectId, fromProjectId, JSON.stringify(taskIds));
}
