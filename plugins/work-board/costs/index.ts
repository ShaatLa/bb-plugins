import type { BbPluginApi } from "@get-bb/plugin-sdk";

/** Most spans Tokenomos' costs.sum takes in one call. */
export const MAX_COST_SPANS = 2000;

type Db = ReturnType<BbPluginApi["storage"]["database"]>;

export type CostSpan = { threadId: string; from: number; to: number | null };
type Event = { task_id: string; thread_id: string; at: string; event: "attach" | "fallback" | "detach" | "link"; dispatch: number; created: string };
type Attachment = { taskId: string; from: number; to: number };

/** Attach..detach intervals of one thread on one task, chronological events in; open ones end at Infinity. */
function attachments(events: Event[]): Attachment[] {
  const out: Attachment[] = [];
  let open: number | null = null;
  let lastClose: number | null = null;
  for (const event of events) {
    const at = Date.parse(event.at);
    if (event.event === "attach") {
      // A dispatch to a task still held takes the thread back from one attached since.
      if (event.dispatch && open !== null) {
        out.push({ taskId: event.task_id, from: open, to: at });
        open = at;
      } else open ??= at;
    } else if (event.event === "detach") {
      // Links older than attach comments only left a detach: assume from task creation.
      const from = open ?? (event === events[0] ? Date.parse(event.created) : null);
      if (from !== null) out.push({ taskId: event.task_id, from: Math.min(from, at), to: at });
      open = null;
      lastClose = at;
    } else if (event.event === "link" && open === null) open = Math.max(at, lastClose ?? at);
  }
  if (open !== null) out.push({ taskId: events[0]!.task_id, from: open, to: Infinity });
  return out;
}

export type OwnedSpan = { taskId: string; threadId: string; from: number; to: number | null };

/**
 * When threads worked on any of the given tasks. A thread works on a task from "Thread attached" or "Dispatched to" to
 * "Thread detached" or "Thread archived", or until now while linked. Workers often stay linked to old tasks while moving on,
 * so at any moment a thread's time belongs to the task it was attached to most recently, across all tasks. Commenters alone
 * (a manager, a reviewer) and parent-fallback links (an orchestrator stands in for a finished worker) never own time. Spans
 * come grouped by thread, oldest first, and merge only within one task. `unsure` lists the (task, thread) pairs whose bounds
 * the rows do not establish: an end with no recorded start, or a start with neither an end nor a surviving link.
 * A card's own Oracle has no link: its history record alone gives the start and end, and no card's entries about that
 * thread are read.
 */
export function ownedSpans(db: Db, taskIds: readonly string[]): { spans: OwnedSpan[]; unsure: { taskId: string; threadId: string }[] } {
  const wanted = new Set(taskIds);
  const wantedJson = JSON.stringify([...wanted]);
  const opens = "(c.body LIKE 'Thread attached%' OR c.body LIKE 'Dispatched to %')";
  const closes = "(c.body LIKE 'Thread detached%' OR c.body LIKE 'Thread archived (automatic):%')";
  // Every attachment of every thread that touched the tasks, on any task: needed to see where it moved on.
  const rows = db.prepare<[string, string, string], Event>(`
    WITH threads(id) AS (
      SELECT c.thread_id FROM comments c WHERE c.task_id IN (SELECT value FROM json_each(?)) AND c.kind = 'system'
        AND c.thread_id LIKE 'thr_%' AND (${opens} OR ${closes})
      UNION SELECT thread_id FROM task_threads WHERE task_id IN (SELECT value FROM json_each(?)) AND preset_name != 'Parent thread'
      UNION SELECT thread_id FROM card_oracle_history WHERE task_id IN (SELECT value FROM json_each(?))
    )
    SELECT c.task_id, c.thread_id, c.created_at AS at, t.created_at AS created,
      CASE WHEN c.body LIKE 'Thread attached (parent fallback):%' THEN 'fallback'
           WHEN ${opens} THEN 'attach' ELSE 'detach' END AS event,
      c.body LIKE 'Dispatched to %' AS dispatch
    FROM comments c JOIN tasks t ON t.id = c.task_id
    WHERE c.kind = 'system' AND c.thread_id IN (SELECT id FROM threads) AND (${opens} OR ${closes})
      AND NOT EXISTS (SELECT 1 FROM card_oracle_history h WHERE h.thread_id = c.thread_id)
    UNION ALL
    SELECT l.task_id, l.thread_id, l.attached_at, t.created_at, 'link', 0
    FROM task_threads l JOIN tasks t ON t.id = l.task_id
    WHERE l.thread_id IN (SELECT id FROM threads) AND l.preset_name != 'Parent thread'
    UNION ALL
    SELECT h.task_id, h.thread_id, h.started_at, t.created_at, 'link', 0
    FROM card_oracle_history h JOIN tasks t ON t.id = h.task_id WHERE h.thread_id IN (SELECT id FROM threads)
    UNION ALL
    -- An end at the start itself still sorts after it: the interval stays bounded.
    SELECT h.task_id, h.thread_id, CASE WHEN h.ended_at <= h.started_at THEN strftime('%Y-%m-%dT%H:%M:%fZ', h.started_at, '+0.001 seconds') ELSE h.ended_at END, t.created_at, 'detach', 0
    FROM card_oracle_history h JOIN tasks t ON t.id = h.task_id WHERE h.thread_id IN (SELECT id FROM threads) AND h.ended_at IS NOT NULL
  `).all(wantedJson, wantedJson, wantedJson);
  // Chronological; a link sorts after an event at the same instant (it mirrors the attach). The task id settles two
  // attachments at the same instant the same way whichever tasks are asked for.
  rows.sort((x, y) => x.at.localeCompare(y.at) || Number(x.event === "link") - Number(y.event === "link") || x.task_id.localeCompare(y.task_id));
  const byThread = new Map<string, Map<string, Event[]>>();
  for (const row of rows) {
    const tasks = byThread.get(row.thread_id) ?? new Map<string, Event[]>();
    byThread.set(row.thread_id, tasks);
    const events = tasks.get(row.task_id) ?? [];
    tasks.set(row.task_id, events);
    events.push(row);
  }
  const spans: OwnedSpan[] = [];
  const unsure: { taskId: string; threadId: string }[] = [];
  for (const [threadId, tasks] of byThread) {
    const all: Attachment[] = [];
    for (const [taskId, events] of tasks) {
      // A link made as a parent fallback keeps that time when the session is later put to work on the card, so it is no
      // start: the dispatch or attach entry is.
      const link = events.find((event) => event.event === "link");
      const inherited = link && events.find((event) => event !== link && event.at >= link.at)?.event === "fallback";
      const kept = inherited ? events.filter((event) => event !== link) : events;
      const own = attachments(kept);
      all.push(...own);
      const endWithoutStart = kept[0]?.event === "detach";
      const startWithoutEnd = own.some((span) => span.to === Infinity) && !link;
      // Promoted by hand, which writes no entry.
      const promotedUnrecorded = inherited && !kept.some((event) => event.event === "attach" && event.at >= link.at);
      if (wanted.has(taskId) && (endWithoutStart || startWithoutEnd || promotedUnrecorded)) unsure.push({ taskId, threadId });
    }
    const points = [...new Set(all.flatMap((span) => [span.from, span.to]))].sort((x, y) => x - y);
    let last: OwnedSpan | undefined;
    for (let i = 0; i + 1 < points.length; i++) {
      const [from, to] = [points[i]!, points[i + 1]!];
      const owner = all
        .filter((span) => span.from <= from && span.to >= to)
        .reduce<Attachment | undefined>((best, span) => (best && best.from >= span.from ? best : span), undefined);
      if (!owner || !wanted.has(owner.taskId)) continue;
      const end = to === Infinity ? null : to;
      if (last?.taskId === owner.taskId && last.to === from) last.to = end;
      else spans.push((last = { taskId: owner.taskId, threadId, from, to: end }));
    }
  }
  return { spans, unsure };
}

/**
 * When threads worked on the task or anything inside it (epic members and subtasks, recursively), as `ownedSpans` splits
 * their time. Newest spans first; taskCount is how many tasks of the tree own any time.
 */
export function taskCostSpans(db: Db, taskId: string): { spans: CostSpan[]; taskCount: number } {
  const tree = db.prepare<[string], { id: string }>(`
    WITH RECURSIVE tree(id) AS (
      SELECT ? UNION SELECT t.id FROM tasks t JOIN tree ON t.epic_id = tree.id OR t.parent_task_id = tree.id
    ) SELECT id FROM tree
  `).all(taskId).map((row) => row.id);
  const owned = ownedSpans(db, tree).spans;
  const spans: CostSpan[] = [];
  for (const { threadId, from, to } of owned) {
    const last = spans.at(-1);
    if (last?.threadId === threadId && last.to === from) last.to = to;
    else spans.push({ threadId, from, to });
  }
  spans.sort((x, y) => (y.to ?? Infinity) - (x.to ?? Infinity));
  return { spans, taskCount: new Set(owned.map((span) => span.taskId)).size };
}

/** Spans for one costs.sum call; the client asks Tokenomos itself so its usage invalidations refresh the cost live. */
export function getTaskCostSpans(db: Db, taskId: string) {
  const { spans, taskCount } = taskCostSpans(db, taskId);
  return { spans: spans.slice(0, MAX_COST_SPANS), truncated: spans.length > MAX_COST_SPANS, taskCount };
}
