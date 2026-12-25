import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { ownedSpans } from "../costs";
import type { TasksStore } from "../db";
import type { Project } from "../db/types";
import { pauseReason } from "../pause/reason";
import type { publicRpcContract } from "../shared/public";
import type { PrSnapshot } from "../shared/git-sync";
import { isClosed, isClosedAsDone, resolveRoles } from "../shared/status-roles";
import { DEFAULT_TASK_STATUSES, statusLabel } from "../shared/statuses";
import { effectiveInProgressStatus } from "../shared/workflow-policy";
import { isImportEntry } from "../transitions/rpc";
import { ORACLE_HISTORY_ROLE } from "../db/oracle-routes";

type Db = ReturnType<BbPluginApi["storage"]["database"]>;
type Input = z.output<(typeof publicRpcContract)["deliveryHistory"]["input"]>;
type Output = z.output<(typeof publicRpcContract)["deliveryHistory"]["output"]>;
type Card = Output["cards"][number];
type Review = Card["reviews"][number];
type Pause = NonNullable<Card["pauses"]>[number];

const DEFAULT_LIMIT = 100;
const PLAN_VERDICT = /^Plan v(\d+):? (approved|changes requested) by /;

type CardRow = { id: string; project_id: string; key: string; title: string; type: "task" | "epic"; status: string; created_at: string; archived_at: string | null; epic_key: string | null };
type Named = { status: string | null; name: string };
/** `relabel`: an archive restore or a status deletion wrote the entry, so nobody moved the card then. */
type Entry = { at: string; from: Named | null; to: Named; relabel: boolean };
type Segment = { status: string | null; name: string | null; from: string; to: string | null };
type History = {
  card: CardRow;
  project: Project;
  segments: Segment[];
  startedAt: string | null;
  closedAt: string | null;
  /** Start of every run of closed statuses, including one the card began in. */
  closedRuns: string[];
  gaps: Set<string>;
};

/** Reads the status names of one project's history entries. */
function statusReader(project: Project) {
  const known = [
    ...(project.statuses ?? []),
    ...DEFAULT_TASK_STATUSES.flatMap(({ id, name }) => [{ id, name }, { id, name: id.replaceAll("_", " ") }]),
  ];
  /** Only a whole label names a status: a renamed "Todo (QA)" is not "Todo". */
  const named = (label: string): Named => ({ status: known.find((entry) => entry.name.toLowerCase() === label.toLowerCase())?.id ?? null, name: label });
  /** The label of `Status changed to <label> by <author> (<cause>)`, and of the older endings. */
  const changed = (text: string, author: string): Named => {
    const by = ` by ${author}`;
    let at = text.indexOf(by);
    while (at >= 0 && !/^( \(.*\))?$/.test(text.slice(at + by.length))) at = text.indexOf(by, at + 1);
    // Older entries say after the label how the move was made, or name another author.
    return named(at >= 0 ? text.slice(0, at).split(" automatically: ")[0]! : text.split(/ by | automatically: | · /)[0]!);
  };
  /** The destination of `Status: <from> → <to> (<cause>)`. */
  const destination = (text: string): Named => {
    const whole = named(text);
    return whole.status !== null ? whole : named(text.replace(/ \([^()]*\)$/, ""));
  };
  return (body: string, author: string): Omit<Entry, "at"> | null => {
    if (body.startsWith("Status changed to ")) return { from: null, to: changed(body.slice("Status changed to ".length), author), relabel: isImportEntry(body, author) };
    const moved = body.slice("Status: ".length);
    // Both labels may hold the arrow: prefer the split whose destination is a known status.
    const splits = [...moved.matchAll(/ → /g)].map((match) => ({ from: named(moved.slice(0, match.index)), to: destination(moved.slice(match.index + match[0].length)) }));
    const split = splits.find((entry) => entry.to.status !== null) ?? splits.at(-1);
    // Only a status deletion writes this form.
    return split ? { ...split, relabel: true } : null;
  };
}

/** What a status means; one the project no longer lists is judged without the status list, so an old Todo is still not started. */
function meaning(project: Project, status: string) {
  const judged = project.statuses?.some((entry) => entry.id === status) ? project : { workflowPolicy: project.workflowPolicy };
  return { closed: isClosed(judged, status), notStarted: resolveRoles(judged).notStarted.includes(status) };
}

function history(card: CardRow, project: Project, entries: Entry[], closure: string | undefined): History {
  const gaps = new Set<string>();
  const segments: Segment[] = [];
  /** Segments that begin at a relabel: their start is no one's move to that status. */
  const relabeled = new Set<Segment>();
  const last = entries.at(-1);
  if (!last) segments.push({ status: card.status, name: statusLabel(card.status, project.statuses), from: card.created_at, to: null });
  else {
    const first = entries[0]!;
    if (!first.from) gaps.add("initial_status_unknown");
    segments.push({ status: first.from?.status ?? null, name: first.from?.name ?? null, from: card.created_at, to: first.at });
    entries.forEach((entry, index) => {
      const segment = { ...entry.to, from: entry.at, to: entries[index + 1]?.at ?? null };
      segments.push(segment);
      if (entry.relabel) relabeled.add(segment);
    });
    if (segments.slice(0, -1).some((segment) => segment.status === null && segment.name !== null)) gaps.add("status_history_incomplete");
    // Every status write adds an entry, so the card names the last status even after a rename.
    if (last.to.status !== null && last.to.status !== card.status) gaps.add("status_history_incomplete");
    segments.at(-1)!.status = card.status;
  }
  const closedRuns: string[] = [];
  let current: string | null = null;
  let running = false;
  segments.forEach((segment, index) => {
    const closed = segment.status !== null && meaning(project, segment.status).closed;
    if (closed && !running) {
      const moved = !relabeled.has(segment);
      if (moved) closedRuns.push(segment.from);
      // A card that begins closed was created so, or closed before entries were written: its closing time is not known.
      current = index > 0 && moved ? segment.from : null;
    }
    running = closed;
  });
  const closedAt = isClosed(project, card.status) ? (closure ?? current) : null;
  if (isClosed(project, card.status) && closedAt === null) gaps.add("status_history_incomplete");
  const inProgress = effectiveInProgressStatus(project);
  const working = segments.filter((segment) => inProgress !== null && segment.status === inProgress);
  const startedAt = working.find((segment) => !relabeled.has(segment))?.from ?? null;
  if (startedAt === null && working.length) gaps.add("status_history_incomplete");
  return { card, project, segments, startedAt, closedAt, closedRuns, gaps };
}

function inPeriod({ project, segments, closedRuns }: History, closures: string[], from: number, to: number): boolean {
  if ([...closures, ...closedRuns].some((at) => Date.parse(at) >= from && Date.parse(at) < to)) return true;
  return segments.some((segment) => {
    if (Math.max(Date.parse(segment.from), from) >= Math.min(segment.to === null ? Infinity : Date.parse(segment.to), to)) return false;
    // An unknown status may have been work: the card is returned with its gap code instead of being dropped.
    if (segment.status === null) return true;
    const { closed, notStarted } = meaning(project, segment.status);
    return !closed && !notStarted;
  });
}

function group<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const list = out.get(key(row));
    if (list) list.push(row);
    else out.set(key(row), [row]);
  }
  return out;
}

const iso = (at: number) => new Date(at).toISOString();

/** Cards of the page, with their sessions, reviews, PRs and pauses. */
function details(db: Db, page: History[]): Card[] {
  const ids = JSON.stringify(page.map(({ card }) => card.id));
  const onPage = "IN (SELECT value FROM json_each(?))";

  const { spans, unsure } = ownedSpans(db, page.map(({ card }) => card.id));
  const spansByTask = group(spans, (span) => span.taskId);
  const unsureByTask = group(unsure, (pair) => pair.taskId);
  const roles = new Map<string, Map<string, string>>();
  // The current link's role wins over the last one saved for reports, and the card's Oracle history over both.
  for (const row of db.prepare<[string, string, string], { task_id: string; thread_id: string; role: string }>(`
    SELECT task_id, thread_id, role FROM (
      SELECT 0 AS rank, task_id, thread_id, role FROM task_session_roles WHERE task_id ${onPage}
      UNION ALL SELECT 1, task_id, thread_id, role FROM task_threads WHERE task_id ${onPage} AND role IS NOT NULL
      UNION ALL SELECT 2, task_id, thread_id, ${ORACLE_HISTORY_ROLE} FROM card_oracle_history WHERE task_id ${onPage}
    ) ORDER BY rank
  `).all(ids, ids, ids)) roles.set(row.task_id, (roles.get(row.task_id) ?? new Map<string, string>()).set(row.thread_id, row.role));

  const code = db.prepare<[string], { id: string; task_id: string; created_at: string; evidence: string }>(
    `SELECT id, task_id, created_at, evidence FROM comments WHERE task_id ${onPage} AND evidence IS NOT NULL`,
  ).all(ids).flatMap((row) => {
    const evidence = JSON.parse(row.evidence) as { kind: string; verdict: "approve" | "changes"; thread?: string; head?: string };
    if (evidence.kind !== "review") return [];
    const review: Review = { kind: "code", verdict: evidence.verdict, at: row.created_at, threadId: evidence.thread ?? null, head: evidence.head };
    return [{ id: row.id, taskId: row.task_id, review }];
  });
  const plan = db.prepare<[string], { id: string; task_id: string; created_at: string; author_name: string; body: string }>(
    `SELECT id, task_id, created_at, author_name, body FROM comments WHERE task_id ${onPage} AND kind = 'system' AND body GLOB 'Plan v*'`,
  ).all(ids).flatMap((row) => {
    const match = PLAN_VERDICT.exec(row.body);
    if (!match) return [];
    const review: Review = { kind: "plan", verdict: match[2] === "approved" ? "approve" : "changes", at: row.created_at, threadId: /thr_[A-Za-z0-9_-]+/.exec(row.author_name)?.[0] ?? null, version: Number(match[1]) };
    return [{ id: row.id, taskId: row.task_id, review }];
  });
  const reviewsByTask = group([...code, ...plan].sort((a, b) => a.review.at.localeCompare(b.review.at) || a.id.localeCompare(b.id)), (row) => row.taskId);

  const prsByTask = group(db.prepare<[string], { task_id: string; link: string; snapshot: string | null; error: string | null }>(
    `SELECT l.task_id, l.payload AS link, s.payload AS snapshot, s.error FROM task_pr_links l
     JOIN tasks t ON t.id = l.task_id
     LEFT JOIN git_pr_snapshots s ON s.project_id = t.project_id AND s.identity = l.identity
     WHERE l.task_id ${onPage} ORDER BY l.task_id, l.identity`,
  ).all(ids), (row) => row.task_id);

  const ended = db.prepare<[string], { task_id: string } & Pause>(
    `SELECT task_id, reason, started_at AS "from", ended_at AS "to" FROM task_pause_spans WHERE task_id ${onPage}`,
  ).all(ids);
  const running = db.prepare<[string], { task_id: string; signal: string; reason: string; started_at: string }>(
    `SELECT task_id, signal, reason, started_at FROM task_pauses WHERE applied = 1 AND task_id ${onPage}`,
  ).all(ids).map((row) => ({ task_id: row.task_id, reason: pauseReason(row.signal, row.reason), from: row.started_at, to: null }));
  const pausesByTask = group([...ended, ...running].sort((a, b) => a.from.localeCompare(b.from) || a.reason.localeCompare(b.reason)), (row) => row.task_id);

  return page.map(({ card, project, segments, startedAt, closedAt, gaps }) => {
    const spansByThread = group(spansByTask.get(card.id) ?? [], (span) => span.threadId);
    const known = roles.get(card.id);
    const unsureThreads = (unsureByTask.get(card.id) ?? []).map((pair) => pair.threadId);
    // A role holder is a session of the card even when its times are lost, as for a parent made lead by hand.
    const sessions = [...new Set([...spansByThread.keys(), ...(known?.keys() ?? []), ...unsureThreads])].map((threadId) => ({
      threadId,
      role: known?.get(threadId) ?? null,
      spans: (spansByThread.get(threadId) ?? []).map((span) => ({ from: iso(span.from), to: span.to === null ? null : iso(span.to) })),
    }));
    if (unsureThreads.length || sessions.some((session) => !session.spans.length)) gaps.add("session_times_incomplete");
    if (sessions.some((session) => session.role === null)) gaps.add("role_unknown");
    const prs = (prsByTask.get(card.id) ?? []).flatMap((row) => {
      const link = JSON.parse(row.link) as { repository: string; number: number; url: string; role?: string; excluded?: boolean };
      if (link.excluded) return [];
      const snapshot = row.snapshot === null ? null : (JSON.parse(row.snapshot) as Partial<PrSnapshot>);
      if (!snapshot || row.error !== null) gaps.add("pr_state_unknown");
      return [{ repository: link.repository, number: link.number, url: link.url, role: link.role ?? "related", state: snapshot?.state ?? null, mergedAt: snapshot?.mergedAt ?? null,
        openedAt: snapshot?.openedAt ?? null, additions: snapshot?.additions ?? null, deletions: snapshot?.deletions ?? null, changedFiles: snapshot?.changedFiles ?? null }];
    });
    return {
      key: card.key,
      title: card.title,
      type: card.type,
      epicKey: card.epic_key,
      archived: card.archived_at !== null,
      createdAt: card.created_at,
      startedAt,
      closedAt,
      outcome: isClosed(project, card.status) ? (isClosedAsDone(project, card.status) ? "done" : "canceled") : null,
      statuses: segments,
      sessions,
      reviews: (reviewsByTask.get(card.id) ?? []).map((row) => row.review),
      prs,
      pauses: (pausesByTask.get(card.id) ?? []).map(({ reason, from, to }) => ({ reason, from, to })),
      gaps: [...gaps],
    };
  });
}

/** The managers of these trackers whose time overlaps the period, whole and oldest first. */
function managerHistory(db: Db, projectIds: string, from: number, to: number): Output["managers"] {
  return db.prepare<[string], { tracker_id: string; thread_id: string | null; candidates: string | null; started_at: string | null; ended_at: string | null }>(
    "SELECT tracker_id, thread_id, candidates, started_at, ended_at FROM manager_history WHERE tracker_id IN (SELECT value FROM json_each(?)) ORDER BY id",
  ).all(projectIds)
    .filter((row) => (row.started_at === null || Date.parse(row.started_at) < to) && (row.ended_at === null || Date.parse(row.ended_at) > from))
    .map((row) => ({
      trackerId: row.tracker_id,
      threadId: row.thread_id,
      ...(row.candidates === null ? {} : { candidates: JSON.parse(row.candidates) as string[] }),
      from: row.started_at,
      to: row.ended_at,
    }));
}

/** Cards closed or in work in the period, with their statuses, sessions, review verdicts and PRs, and the trackers' managers. Reads only. */
export function deliveryHistory(db: Db, store: TasksStore, input: Input): Output {
  const own = store.getProject(input.projectId);
  const projects = own ? [own] : store.listProjects().filter((project) => project.linkedBbProjectId === input.projectId);
  if (!projects.length) throw new Error(`Project not found: ${input.projectId}`);
  const projectIds = JSON.stringify(projects.map((project) => project.id));
  const inProjects = "t.project_id IN (SELECT value FROM json_each(?))";

  const cards = db.prepare<[string], CardRow>(
    `SELECT t.id, t.project_id, p.prefix || '-' || t.number AS key, t.title, t.type, t.status, t.created_at, t.archived_at,
       ep.prefix || '-' || e.number AS epic_key
     FROM tasks t JOIN projects p ON p.id = t.project_id
     LEFT JOIN tasks e ON e.id = t.epic_id LEFT JOIN projects ep ON ep.id = e.project_id
     WHERE ${inProjects} ORDER BY t.id`,
  ).all(projectIds);
  const readers = new Map(projects.map((project) => [project.id, { project, read: statusReader(project) }]));
  const entries = new Map<string, Entry[]>();
  for (const row of db.prepare<[string], { task_id: string; project_id: string; author_name: string; body: string; created_at: string }>(
    `SELECT c.task_id, t.project_id, c.author_name, c.body, c.created_at FROM comments c JOIN tasks t ON t.id = c.task_id
     WHERE ${inProjects} AND c.kind = 'system' AND (c.body GLOB 'Status changed to *' OR c.body GLOB 'Status: *')
     ORDER BY c.created_at, c.id`,
  ).all(projectIds)) {
    const parsed = readers.get(row.project_id)!.read(row.body, row.author_name);
    if (!parsed) continue;
    const entry = { at: row.created_at, ...parsed };
    const list = entries.get(row.task_id);
    if (list) list.push(entry);
    else entries.set(row.task_id, [entry]);
  }
  const closures = group(db.prepare<[string], { task_id: string; closed_at: string; reopened_at: string | null }>(
    `SELECT c.task_id, c.closed_at, c.reopened_at FROM task_closures c JOIN tasks t ON t.id = c.task_id WHERE ${inProjects} ORDER BY c.rowid`,
  ).all(projectIds), (row) => row.task_id);

  const from = Date.parse(input.from);
  const to = Date.parse(input.to);
  const limit = input.limit ?? DEFAULT_LIMIT;
  const found: History[] = [];
  for (const card of cards) {
    if (input.cursor !== undefined && card.id <= input.cursor) continue;
    const rows = closures.get(card.id) ?? [];
    const latest = rows.at(-1);
    const read = history(card, readers.get(card.project_id)!.project, entries.get(card.id) ?? [], latest?.reopened_at === null ? latest.closed_at : undefined);
    if (!inPeriod(read, rows.map((row) => row.closed_at), from, to)) continue;
    found.push(read);
    // One past the page tells whether another page follows.
    if (found.length > limit) break;
  }
  const page = found.slice(0, limit);
  return { cards: details(db, page), managers: managerHistory(db, projectIds, from, to), nextCursor: found.length > limit ? page.at(-1)!.card.id : null };
}
