/**
 * Which open cards are on their last step: development is over, and only checks, installation and closing remain. Read from the cards' records alone, so no status,
 * session role or report type a project may rename or delete takes the rule away. Too few records mean an ordinary started card.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isClosedIn } from "../db/status-sql";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

interface EvidenceRow { task_id: string; at: string; kind: "review" | "qa" | "merge" | "deploy"; verdict: string | null; thread: string | null; head: string | null; merge: string | null; part: string | null }
interface Link { role: string; confirmed: number; part: string | null; at: string; state: string | null }

const short = (sha: string) => sha.slice(0, 7);

/**
 * The cards on their last step, each with the fact that says so (`approved abc1234, release def5678`). All of these hold:
 * the newest review record approves; no linked PR is open or draft and every delivering one is merged; every part of the newest declared delivery is merged;
 * a release is recorded after that approval (a deployment, or a passed commit watch); no session joined between the two, except one with its own `review` or `qa`
 * record there (it only checked); and the approval is newer than the card's latest reopening, plan defect and plan approval.
 */
export function lastStepFacts(db: Database, projectId: string): Map<string, string> {
  const records = db.prepare<[string], EvidenceRow>(
    `SELECT c.task_id, c.created_at AS at, json_extract(c.evidence,'$.kind') AS kind, json_extract(c.evidence,'$.verdict') AS verdict, json_extract(c.evidence,'$.thread') AS thread,
       json_extract(c.evidence,'$.head') AS head, json_extract(c.evidence,'$.merge') AS merge, json_extract(c.evidence,'$.part') AS part
     FROM tasks t JOIN comments c ON c.task_id=t.id
     WHERE t.project_id=? AND t.archived_at IS NULL AND t.type<>'epic' AND NOT ${isClosedIn("t")} AND json_extract(c.evidence,'$.kind') IN ('review','qa','merge','deploy')
     ORDER BY c.created_at, c.id`).all(projectId);
  const byTask = new Map<string, EvidenceRow[]>();
  for (const record of records) byTask.set(record.task_id, [...(byTask.get(record.task_id) ?? []), record]);

  const watchOf = db.prepare<[string, string], { sha: string; at: string }>("SELECT sha, registered_at AS at FROM commit_watches WHERE task_id=? AND registered_at>=? AND state='passed' AND stopped IS NULL");
  const restarted = db.prepare<[string, string, string, string, string, string], { one: number }>(
    `SELECT 1 AS one FROM task_closures WHERE task_id=? AND reopened_at>=?
     UNION ALL SELECT 1 FROM task_triage r JOIN comments c ON c.id=r.defect_comment_id WHERE r.task_id=? AND c.created_at>=?
     UNION ALL SELECT 1 FROM task_plans WHERE task_id=? AND approved_at>=? LIMIT 1`);
  const joined = db.prepare<[string, string, string], { thread: string }>("SELECT thread_id AS thread FROM task_threads WHERE task_id=? AND attached_at>? AND attached_at<=?");
  const linksOf = db.prepare<[string], Link>(
    `SELECT json_extract(l.payload,'$.role') AS role, json_extract(l.payload,'$.confirmed') AS confirmed, json_extract(l.payload,'$.part') AS part,
       json_extract(l.payload,'$.updatedAt') AS at, json_extract(s.payload,'$.state') AS state
     FROM task_pr_links l JOIN tasks t ON t.id=l.task_id LEFT JOIN git_pr_snapshots s ON s.project_id=t.project_id AND s.identity=l.identity
     WHERE l.task_id=? AND COALESCE(json_extract(l.payload,'$.excluded'),0)=0`);

  const facts = new Map<string, string>();
  for (const [taskId, own] of byTask) {
    const approval = own.filter((record) => record.kind === "review").at(-1);
    if (approval?.verdict !== "approve") continue;
    // The first release after the approval: a session that joins after it is checking or installing it.
    const deploy = own.find((record) => record.kind === "deploy" && record.at >= approval.at);
    const watch = watchOf.get(taskId, approval.at);
    const release = [...(deploy ? [{ sha: deploy.merge!, at: deploy.at }] : []), ...(watch ? [watch] : [])].sort((a, b) => a.at.localeCompare(b.at))[0];
    if (!release) continue;
    if (restarted.get(taskId, approval.at, taskId, approval.at, taskId, approval.at)) continue;
    // Told apart by the records, not the role: a session whose own check is on the card by the release started no further work.
    const checkers = new Set(own.filter((record) => (record.kind === "review" || record.kind === "qa") && record.at >= approval.at && record.at <= release.at).map((record) => record.thread));
    if (joined.all(taskId, approval.at, release.at).some((session) => !checkers.has(session.thread))) continue;
    const links = linksOf.all(taskId);
    const delivering = links.filter((link) => link.confirmed && link.role === "delivers");
    if (links.some((link) => link.state === "open" || link.state === "draft") || delivering.some((link) => link.state !== "merged")) continue;
    if (!delivered([...own.filter((record) => record.kind === "merge"), ...delivering])) continue;
    facts.set(taskId, `approved ${short(approval.head!)}, release ${short(release.sha)}`);
  }
  return facts;
}

/** Whether every part of the newest declared total is merged; `merged` are the merge records and the merged delivering links. No declared part means no parts. */
function delivered(merged: readonly { part: string | null; at: string }[]): boolean {
  const parts = merged.filter((item) => item.part !== null).sort((a, b) => a.at.localeCompare(b.at)).map((item) => item.part!.split("/").map(Number) as [number, number]);
  const total = parts.at(-1)?.[1] ?? 0;
  const done = new Set(parts.map(([part]) => part));
  return Array.from({ length: total }, (_, index) => index + 1).every((part) => done.has(part));
}
