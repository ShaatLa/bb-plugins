import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { assertNoSecretsInValue } from "../shared/secret-guard";
import {
  gitSyncConfigSchema,
  prLinkSchema,
  prSnapshotSchema,
  prIdentity,
  overlapEnabled,
  observationStale,
  observationTtl,
  type GitSyncConfig,
  type PrLink,
  type Overlap,
  type PrSnapshot,
} from "../shared/git-sync";

import { prepareOverlaps } from "./overlap";
import { touchAttention } from "../attention/ledger";
import { recordPlanDebtEvent } from "../plan-debt/store";
import { captureBaselineOwner } from "../review-gate/authors";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
export function createGitSyncStore(db: Database) {
  const config = (projectId: string): GitSyncConfig => {
    const row = db
      .prepare<
        [string],
        { payload: string }
      >("SELECT payload FROM git_sync_projects WHERE project_id = ?")
      .get(projectId);
    return gitSyncConfigSchema.parse(row ? JSON.parse(row.payload) : {});
  };
  const links = (taskId?: string): PrLink[] =>
    db
      .prepare<string[], { payload: string }>(
        `SELECT payload FROM task_pr_links ${taskId ? "WHERE task_id = ?" : ""} ORDER BY task_id, identity`,
      )
      .all(...(taskId ? [taskId] : []))
      .map((row) => prLinkSchema.parse(JSON.parse(row.payload)));
  /** `renamedFrom` is the link this one replaces under a new identity: its confirmation carries over, so a rename is not a new confirmation. */
  const saveLink = (value: PrLink, renamedFrom?: PrLink) => {
    const link = prLinkSchema.parse(value);
    assertNoSecretsInValue(link, "PR link");
    return db.transaction(() => {
      const before = db.prepare<[string, string], { payload: string }>("SELECT payload FROM task_pr_links WHERE task_id = ? AND identity = ?").get(link.taskId, prIdentity(link));
      db.prepare<[string, string, string]>(
        "INSERT INTO task_pr_links(task_id, identity, payload) VALUES (?, ?, ?) ON CONFLICT(task_id, identity) DO UPDATE SET payload=excluded.payload",
      ).run(link.taskId, prIdentity(link), JSON.stringify(link));
      // A link that becomes confirmed, from new or unconfirmed, is a plan-debt trigger of the card's open episode.
      const was = before ? prLinkSchema.parse(JSON.parse(before.payload)) : renamedFrom ?? null;
      if (link.confirmed && !link.excluded && !(was?.confirmed && !was.excluded)) recordPlanDebtEvent(db, link.taskId, `pr:${prIdentity(link)}`);
      // The first explicit owner of a PR opened it: claimed once, in the transaction that writes the link. A later owner edit adds nothing durable.
      if (link.ownerThreadId && !link.excluded) captureBaselineOwner(db, link.taskId, prIdentity(link), link.ownerThreadId);
      touchAttention(db, [link.taskId]);
      return link;
    })();
  };
  // A snapshot write changes the PR facts of every card linked to that PR, so those cards are recomputed in its transaction.
  const touchLinked = (projectId: string, identities: readonly string[]) =>
    touchAttention(db, db.prepare<[string, string], { task_id: string }>(
      "SELECT l.task_id FROM task_pr_links l CROSS JOIN tasks t ON t.id=l.task_id WHERE t.project_id=? AND l.identity IN (SELECT value FROM json_each(?))",
    ).all(projectId, JSON.stringify(identities)).map((row) => row.task_id));
  let cached: { projectId: string; token: string; evaluate: (taskId: string) => Overlap[]; results: Map<string, Overlap[]> } | undefined;
  // One project scan per call, not per task: board summaries arrive in batches of hundreds.
  function overlapsForTasks(taskIds: readonly string[]) {
    const result = new Map<string, Overlap[]>();
    const byProject = new Map<string, string[]>();
    for (const taskId of new Set(taskIds)) {
      const task = db.prepare<[string], { projectId: string }>("SELECT project_id AS projectId FROM tasks WHERE id=?").get(taskId);
      if (task) byProject.set(task.projectId, [...(byProject.get(task.projectId) ?? []), taskId]);
    }
    for (const [projectId, ids] of byProject) {
      const projectConfig = config(projectId);
      const rows = db.prepare<[string], { taskId: string; taskKey: string; link: string; snapshot: string }>(`SELECT t.id AS taskId, p.prefix || '-' || t.number AS taskKey, l.payload AS link, s.payload AS snapshot FROM task_pr_links l JOIN tasks t ON t.id=l.task_id JOIN projects p ON p.id=t.project_id JOIN git_pr_snapshots s ON s.project_id=t.project_id AND s.identity=l.identity WHERE t.project_id=? AND s.payload IS NOT NULL AND COALESCE(json_extract(l.payload, '$.excluded'), 0)=0 AND json_extract(s.payload, '$.state') IN ('open', 'draft') AND json_extract(s.payload, '$.files') IS NOT NULL`).all(projectId);
      // Comparing the actual inputs also catches same-connection writes and uncommitted changes.
      const token = JSON.stringify([projectConfig, rows]);
      if (!cached || cached.projectId !== projectId || cached.token !== token) {
        const snapshots = new Map<string, PrSnapshot>();
        const entries = rows.map(row => {
          let snapshot = snapshots.get(row.snapshot);
          if (!snapshot) { snapshot = prSnapshotSchema.parse(JSON.parse(row.snapshot)); snapshots.set(row.snapshot, snapshot); }
          return { ...row, link: prLinkSchema.parse(JSON.parse(row.link)), snapshot };
        }).filter(row => projectConfig.repositories.includes(row.link.repository));
        cached = { projectId, token, evaluate: prepareOverlaps(entries, overlapEnabled(projectConfig) ? projectConfig.overlapRules ?? [] : []), results: new Map() };
      }
      for (const taskId of ids) {
        let overlaps = cached.results.get(taskId);
        if (!overlaps) { overlaps = cached.evaluate(taskId); cached.results.set(taskId, overlaps); }
        result.set(taskId, overlaps);
      }
    }
    return result;
  }
  const store = {
    overlaps(taskId: string) {
      return overlapsForTasks([taskId]).get(taskId) ?? [];
    },
    overlapsForTasks,
    summaries(taskIds: string[]) {
      if (!taskIds.length) return [];
      const rows = db.prepare<string[], {
        taskId: string; projectId: string; repository: string; state: string | null;
        ci: string | null; observedAt: string | null; error: string | null;
        mergedAt: string | null; mergeSha: string | null; updatedAt: string | null; coverage: string | null; baseBranch: string | null;
      }>(`SELECT l.task_id AS taskId, t.project_id AS projectId,
        json_extract(l.payload, '$.repository') AS repository,
        json_extract(s.payload, '$.state') AS state,
        json_extract(s.payload, '$.ci') AS ci,
        json_extract(s.payload, '$.observedAt') AS observedAt, s.error,
        json_extract(s.payload, '$.mergedAt') AS mergedAt, json_extract(s.payload, '$.mergeSha') AS mergeSha, json_extract(s.payload, '$.updatedAt') AS updatedAt,
        json_extract(s.payload, '$.coverage') AS coverage, json_extract(s.payload, '$.baseBranch') AS baseBranch
        FROM task_pr_links l JOIN tasks t ON t.id=l.task_id
        LEFT JOIN git_pr_snapshots s ON s.project_id=t.project_id AND s.identity=l.identity
        WHERE l.task_id IN (${taskIds.map(() => "?").join(",")})
        AND COALESCE(json_extract(l.payload, '$.excluded'), 0)=0`).all(...taskIds);
      const configs = new Map<string, GitSyncConfig>();
      const summaries = new Map<string, { taskId: string; total: number; merged: number; failing: number; pending: number; stale: boolean }>();
      const now = Date.now();
      for (const row of rows) {
        let settings = configs.get(row.projectId);
        if (!settings) { settings = config(row.projectId); configs.set(row.projectId, settings); }
        const summary = summaries.get(row.taskId) ?? { taskId: row.taskId, total: 0, merged: 0, failing: 0, pending: 0, stale: false };
        summary.total++;
        if (row.state === "merged") summary.merged++;
        if (row.ci === "failing") summary.failing++;
        if (row.ci === "pending") summary.pending++;
        summary.stale ||= !row.observedAt || !row.state || Boolean(row.error) || !settings.repositories.includes(row.repository)
          || observationStale(row.observedAt, observationTtl({ ...row, state: row.state as PrSnapshot["state"], updatedAt: row.updatedAt ?? "", observedAt: row.observedAt, coverage: JSON.parse(row.coverage ?? "[]") }, settings, now), now);
        summaries.set(row.taskId, summary);
      }
      return [...new Set(taskIds)].flatMap((id) => summaries.has(id) ? [summaries.get(id)!] : []);
    },
    linksForProject(projectId: string): PrLink[] {
      return db.prepare<[string], { payload: string }>(
        "SELECT l.payload FROM task_pr_links l JOIN tasks t ON t.id=l.task_id WHERE t.project_id=? ORDER BY l.task_id, l.identity",
      ).all(projectId).map((row) => prLinkSchema.parse(JSON.parse(row.payload)));
    },
    waitingDeployments(projectId: string) {
      const rows = db.prepare<[string], { identity: string; remoteId: string }>(
        "SELECT identity, remote_id AS remoteId FROM pr_deploy_waits WHERE project_id=? AND state='waiting'",
      ).all(projectId);
      const identities = new Set(rows.map(row => row.identity));
      const remoteIds = new Set(rows.map(row => row.remoteId));
      return (identity: string, remoteId: string | null | undefined) => identities.has(identity) || (remoteId != null && remoteIds.has(remoteId));
    },
    /** Attempt bookkeeping plus the few observation fields a pass needs to skip or order a PR without parsing its payload. */
    attempts(projectId: string) {
      return new Map(db.prepare<[string], {
        identity: string; lastAttemptAt: number | null; failureCount: number; error: string | null;
        state: PrSnapshot["state"] | null; mergedAt: string | null; updatedAt: string | null; observedAt: string | null; coverage: string | null;
        remoteId: string | null; mergeSha: string | null; baseBranch: string | null;
      }>(
        `SELECT identity, last_attempt_at AS lastAttemptAt, failure_count AS failureCount, error,
          json_extract(payload, '$.remoteId') AS remoteId, json_extract(payload, '$.mergeSha') AS mergeSha,
          json_extract(payload, '$.state') AS state, json_extract(payload, '$.mergedAt') AS mergedAt,
          json_extract(payload, '$.updatedAt') AS updatedAt, json_extract(payload, '$.observedAt') AS observedAt,
          json_extract(payload, '$.coverage') AS coverage, json_extract(payload, '$.baseBranch') AS baseBranch
        FROM git_pr_snapshots WHERE project_id=?`,
      ).all(projectId).map((row) => [row.identity, row]));
    },
    /** Existing (task, PR) pairs of a project, so discovery skips links it already has. */
    linkKeys(projectId: string) {
      return new Set(db.prepare<[string], { key: string }>(
        "SELECT l.task_id || ' ' || l.identity AS key FROM task_pr_links l JOIN tasks t ON t.id=l.task_id WHERE t.project_id=?",
      ).all(projectId).map((row) => row.key));
    },
    config,
    links,
    saveLink,
    setConfig(projectId: string, value: GitSyncConfig) {
      const parsed = gitSyncConfigSchema.parse(value);
      assertNoSecretsInValue(parsed, "Git sync configuration");
      db.prepare<[string, string]>(
        "INSERT INTO git_sync_projects(project_id, payload) VALUES (?, ?) ON CONFLICT(project_id) DO UPDATE SET payload=excluded.payload, last_attempt_at=NULL",
      ).run(projectId, JSON.stringify(parsed));
      return parsed;
    },
    due(projectId: string) {
      const row = db
        .prepare<
          [string],
          { last_attempt_at: number | null }
        >("SELECT last_attempt_at FROM git_sync_projects WHERE project_id = ?")
        .get(projectId);
      return (
        !row?.last_attempt_at ||
        Date.now() - row.last_attempt_at >=
          config(projectId).pollMinutes * 60_000
      );
    },
    attempted(projectId: string) {
      db.prepare<[number, string]>(
        "UPDATE git_sync_projects SET last_attempt_at=? WHERE project_id=?",
      ).run(Date.now(), projectId);
    },
    snapshot(projectId: string, link: Pick<PrLink, "repository" | "number">) {
      const row = db
        .prepare<
          [string, string],
          { payload: string | null; error: string | null }
        >("SELECT payload, error FROM git_pr_snapshots WHERE project_id=? AND identity=?")
        .get(projectId, prIdentity(link));
      return {
        snapshot: row?.payload
          ? prSnapshotSchema.parse(JSON.parse(row.payload))
          : null,
        error: row?.error ?? null,
      };
    },
    markAttempt(projectId: string, link: Pick<PrLink, "repository" | "number">) {
      db.prepare<[string, string, number]>(
        "INSERT INTO git_pr_snapshots(project_id, identity, last_attempt_at) VALUES (?, ?, ?) ON CONFLICT(project_id, identity) DO UPDATE SET last_attempt_at=excluded.last_attempt_at",
      ).run(projectId, prIdentity(link), Date.now());
    },
    /** Put back the attempt time `markAttempt` replaced, when the read was deferred rather than tried. */
    restoreAttempt(projectId: string, link: Pick<PrLink, "repository" | "number">, lastAttemptAt: number | null) {
      db.prepare<[number | null, string, string]>("UPDATE git_pr_snapshots SET last_attempt_at=? WHERE project_id=? AND identity=?").run(lastAttemptAt, projectId, prIdentity(link));
    },
    saveSnapshot(
      projectId: string,
      link: Pick<PrLink, "repository" | "number">,
      snapshot: PrSnapshot,
    ) {
      const value = prSnapshotSchema.parse(snapshot);
      db.prepare<[string, string, string, number]>(
        "INSERT INTO git_pr_snapshots(project_id, identity, payload, error, last_attempt_at) VALUES (?, ?, ?, NULL, ?) ON CONFLICT(project_id, identity) DO UPDATE SET payload=excluded.payload, error=NULL, last_attempt_at=excluded.last_attempt_at, failure_count=0",
      ).run(projectId, prIdentity(link), JSON.stringify(value), Date.now());
      // A repository rename is a durable identity update, not a new delivery link.
      const linked = db.prepare<[string, string], { payload: string }>(
        "SELECT l.payload FROM task_pr_links l JOIN tasks t ON t.id=l.task_id WHERE t.project_id=? AND l.identity=?",
      ).all(projectId, prIdentity(link));
      for (const row of linked) {
        const current = prLinkSchema.parse(JSON.parse(row.payload));
        const next = {
          ...current,
          repository: value.repository,
          number: value.number,
          url: value.url,
          remoteId: value.remoteId,
        };
        if (JSON.stringify(next) === JSON.stringify(current)) continue;
        const canonical = links(current.taskId).find(
          (item) => prIdentity(item) === prIdentity(next),
        );
        if (canonical && prIdentity(next) !== prIdentity(current)) {
          saveLink({
            ...next,
            ...canonical,
            excluded: next.excluded || canonical.excluded,
          });
        } else saveLink(next, current);
        if (prIdentity(next) !== prIdentity(current))
          db.prepare<[string, string]>(
            "DELETE FROM task_pr_links WHERE task_id=? AND identity=?",
          ).run(current.taskId, prIdentity(current));
      }
      if (prIdentity(link) !== prIdentity(value))
        db.prepare<[string, string, string, number]>(
          "INSERT INTO git_pr_snapshots(project_id, identity, payload, error, last_attempt_at) VALUES (?, ?, ?, NULL, ?) ON CONFLICT(project_id, identity) DO UPDATE SET payload=excluded.payload, error=NULL, last_attempt_at=excluded.last_attempt_at, failure_count=0",
        ).run(projectId, prIdentity(value), JSON.stringify(value), Date.now());
    },
    fail(
      projectId: string,
      link: Pick<PrLink, "repository" | "number">,
      error: string,
    ) {
      db.prepare<[string, string, string, number]>(
        "INSERT INTO git_pr_snapshots(project_id, identity, payload, error, last_attempt_at, failure_count) VALUES (?, ?, NULL, ?, ?, 1) ON CONFLICT(project_id, identity) DO UPDATE SET error=CASE WHEN error IS excluded.error THEN error ELSE excluded.error END, last_attempt_at=excluded.last_attempt_at, failure_count=failure_count+1",
      ).run(projectId, prIdentity(link), error, Date.now());
    },
  };
  return {
    ...store,
    saveSnapshot: (projectId: string, link: Pick<PrLink, "repository" | "number">, snapshot: PrSnapshot) =>
      db.transaction(() => {
        store.saveSnapshot(projectId, link, snapshot);
        touchLinked(projectId, [prIdentity(link), prIdentity(snapshot)]);
      })(),
    fail: (projectId: string, link: Pick<PrLink, "repository" | "number">, error: string) =>
      db.transaction(() => {
        store.fail(projectId, link, error);
        touchLinked(projectId, [prIdentity(link)]);
      })(),
  };
}
