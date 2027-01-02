import { COMMIT_BUILD_SCOPE } from "../shared/commit-build-scope";
import { createHash, randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksStore } from "../db";
import { cardComment } from "../notices/once";
import { currentLead } from "../plans/iteration-routing";
import { errorMessage } from "../shared/errors";
import { isClosedStatus } from "../shared/workflow-policy";
import type { CommitWatch, GitSyncConfig } from "../shared/git-sync";
import { commitMarker, deliverWithReceipt, searchAttentionMarker, type HistoryCursor, type Receipt } from "../steer";
import { GithubError, type CommitState, type GithubClient } from "./github";
import { createGitSyncStore } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
export const COMMIT_WATCH = {
  /** How often an unreported build is read. */
  pollMs: 2 * MINUTE,
  /** How often a reported build is read again, for reruns and late runs. */
  rerunPollMs: 10 * MINUTE,
  /** Two complete reads this far apart must agree before a result goes out, so a late run is not missed. */
  settleMs: 2 * MINUTE,
  /** A written notice still found nowhere this long after the write never reached the host. */
  resendMs: 5 * MINUTE,
  /** How long an unreadable history is waited for before the notice is sent again, at the risk of a rare duplicate. */
  unreadableMs: 30 * MINUTE,
  noStartMs: 30 * MINUTE,
  deadlineMs: 120 * MINUTE,
  lifetimeMs: 7 * DAY,
} as const;
const BACKOFF_CAP_MS = 60 * MINUTE;
const later = (attempts: number) => new Date(Date.now() + Math.min(BACKOFF_CAP_MS, MINUTE * 2 ** Math.max(0, attempts - 1))).toISOString();
const NO_LEAD = "No live lead to tell; this is recorded on the card only.";

type Detail = { required: number; total: number; failed: string[]; waiting: string[]; reason?: string };
export type Judgement =
  | { state: "no_runs" | "pending" | "indeterminate"; detail: Detail }
  | { state: "passed" | "failed"; key: string; detail: Detail };

const clean = (names: (string | null)[]) => [...new Set(names.map((name) => (name ?? "unnamed").replace(/\s+/g, " ").trim()))].sort();

/** The configured checks of the commit, or every push run when none is configured. Never a result from zero runs or an unknown conclusion. */
export function judgeCommit(value: CommitState): Judgement {
  const detail: Detail = { required: value.required.length, total: 0, failed: [], waiting: [] };
  let results: { name: string | null; state: CommitState["checks"][number]["state"]; identity: (string | number | null)[] }[];
  if (value.required.length) {
    if (!value.checks.length && !value.runs.length) return { state: "no_runs", detail: { ...detail, waiting: clean(value.required) } };
    results = value.required.flatMap((name) => {
      const matching = value.checks.filter((check) => check.name === name);
      return matching.length
        ? matching.map((check) => ({ name: check.name, state: check.state, identity: [check.name, check.appId, check.id] }))
        : [{ name, state: "pending" as const, identity: [name] }];
    });
  } else {
    const latest = new Map<number, CommitState["runs"][number]>();
    for (const run of value.runs) {
      const old = latest.get(run.workflowId);
      if (!old || run.id > old.id || (run.id === old.id && run.attempt > old.attempt)) latest.set(run.workflowId, run);
    }
    if (!latest.size) return { state: "no_runs", detail };
    results = [...latest.values()].map((run) => ({ name: run.name, state: run.state, identity: [run.workflowId, run.id, run.attempt] }));
  }
  detail.total = results.length;
  detail.waiting = clean(results.filter((result) => result.state === "pending").map((result) => result.name));
  detail.failed = clean(results.filter((result) => result.state === "failed" || result.state === "cancelled").map((result) => result.name));
  if (detail.waiting.length) return { state: "pending", detail };
  const unknown = clean(results.filter((result) => result.state === "unknown").map((result) => result.name));
  if (unknown.length) return { state: "indeterminate", detail: { ...detail, reason: `unknown conclusion of ${unknown.join(", ")}` } };
  const identities = results.map((result) => JSON.stringify([...result.identity, result.state])).sort();
  return { state: detail.failed.length ? "failed" : "passed", key: createHash("sha256").update(identities.join("\n")).digest("hex"), detail };
}

type WatchRow = {
  id: string; task_id: string; project_id: string; repository: string; sha: string; registered_at: string; stopped: CommitWatch["stopped"];
  state: CommitWatch["state"]; detail: string; error: string | null; observed_at: string | null; next_poll_at: string | null;
  candidate: string | null; candidate_at: string | null; reported: string | null;
};
type DeliveryRow = {
  id: string; watch_id: string; once_key: string; body: string; state: "pending" | "sending" | "sent" | "unknown" | "canceled"; thread_id: string | null;
  attempts: number; attempted_at: string | null; accepted_at: string | null; next_at: string | null; cursor: string | null; error: string | null; created_at: string;
};

const commitUrl = (watch: Pick<WatchRow, "repository" | "sha">) => `https://github.com/${watch.repository}/commit/${watch.sha}`;
const head = (watch: WatchRow, key: string) => `${key} · commit ${watch.sha.slice(0, 7)} (${watch.repository})`;

/** Why the watch's card no longer waits for this commit; null while it does. */
function cardGone(db: Database, watch: Pick<WatchRow, "task_id" | "project_id">): "closed" | "archived" | "moved" | null {
  const task = db.prepare<[string], { project_id: string; status: string; archived_at: string | null; workflow_policy: string | null }>(
    "SELECT t.project_id, t.status, t.archived_at, p.workflow_policy FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?").get(watch.task_id);
  if (!task || task.project_id !== watch.project_id) return "moved";
  if (task.archived_at) return "archived";
  return isClosedStatus({ workflowPolicy: task.workflow_policy === null ? null : JSON.parse(task.workflow_policy) }, task.status) ? "closed" : null;
}

/** The lifecycle stop recorded on the watch, or what the card says now; an expired watch still owes its notices. */
const over = (db: Database, watch: Pick<WatchRow, "task_id" | "project_id" | "stopped">) =>
  watch.stopped && watch.stopped !== "expired" ? watch.stopped : cardGone(db, watch);

/** The delivery behind a notice's marker, only while the marker names its latest attempt and that attempt may have been written. */
function written(db: Database, text: string) {
  const [, id = "", attempt = ""] = /<!-- work-board-commit-watch:([^\s:]+):(\d+) -->\s*$/.exec(text) ?? [];
  const row = db.prepare<[string], { task_id: string; project_id: string; stopped: CommitWatch["stopped"]; state: DeliveryRow["state"]; thread_id: string | null; attempts: number; key: string }>(
    `SELECT w.task_id, w.project_id, w.stopped, d.state, d.thread_id, d.attempts, p.prefix || '-' || t.number AS key FROM commit_deliveries d
     JOIN commit_watches w ON w.id=d.watch_id JOIN tasks t ON t.id=w.task_id JOIN projects p ON p.id=t.project_id WHERE d.id=?`).get(id);
  const live = row !== undefined && row.attempts === Number(attempt) && (row.state === "sending" || row.state === "sent" || row.state === "unknown");
  return { id, key: row?.key ?? "", row: live ? row : undefined };
}

/** The notice a queued message carries: current while it is the latest attempt for its recipient and the card still waits. */
export function commitNotice(db: Database, text: string, recipient: string): { key: string; current: () => boolean } {
  return {
    key: written(db, text).key,
    current: () => {
      const { row } = written(db, text);
      return Boolean(row && !over(db, row) && row.thread_id === recipient);
    },
  };
}

/** A notice the dispatch gate took back because its watch or card moved on: nothing sends it again. A replaced attempt is left alone. */
export function withdrawCommitNotice(db: Database, text: string): void {
  const { id, row } = written(db, text);
  if (row && over(db, row)) db.prepare("UPDATE commit_deliveries SET state='canceled', next_at=NULL, cursor=NULL WHERE id=?").run(id);
}

export function createCommitWatchService(bb: BbPluginApi, tasks: TasksStore) {
  const db = bb.storage.database();
  const data = createGitSyncStore(db);
  const iso = (at = Date.now()) => new Date(at).toISOString();
  const rowOf = (taskId: string) => db.prepare<[string], WatchRow>("SELECT * FROM commit_watches WHERE task_id=?").get(taskId);
  const publish = (watch: Pick<WatchRow, "task_id" | "project_id">) => bb.realtime.publish("prs:changed", { taskId: watch.task_id, projectId: watch.project_id });
  const requireTask = (taskId: string) => {
    const task = tasks.getTask(taskId);
    if (!task) throw new Error("Task not found");
    return task;
  };

  function get(taskId: string): CommitWatch | null {
    requireTask(taskId);
    const row = rowOf(taskId);
    if (!row) return null;
    const detail = JSON.parse(row.detail) as Partial<Detail>;
    const notices = db.prepare<[string], DeliveryRow>("SELECT * FROM commit_deliveries WHERE watch_id=? ORDER BY created_at, id").all(row.id);
    return {
      repository: row.repository, sha: row.sha, url: commitUrl(row), registeredAt: row.registered_at, stopped: row.stopped,
      // A failed latest read is not the last good state: nothing is known about the build now.
      state: row.error ? "indeterminate" : row.state,
      required: detail.required ?? 0, total: detail.total ?? 0, failed: detail.failed ?? [], waiting: detail.waiting ?? [],
      reason: row.error ?? detail.reason ?? null, observedAt: row.observed_at,
      notices: notices.map((notice) => ({ text: notice.body, state: notice.state, threadId: notice.thread_id, createdAt: notice.created_at, error: notice.error })),
    };
  }

  /**
   * Register the commit a card waits for. The same pair changes nothing, stopped or not, so no timer restarts and no result is told
   * twice; another one replaces the watch and restarts its clock.
   */
  function watch(taskId: string, sha: string, repository?: string): CommitWatch {
    const task = requireTask(taskId);
    if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error(`Give the full 40-character commit SHA, got "${sha}"`);
    const config = data.config(task.projectId);
    if (!config.enabled) throw new Error("Git/PR sync is disabled for this project");
    let repo: string | undefined;
    if (repository) {
      repo = config.repositories.find((name) => name.toLowerCase() === repository.toLowerCase());
      if (!repo) throw new Error(`Repository ${repository} is not configured in the project's Git/PR sync settings`);
    } else {
      if (config.repositories.length !== 1) throw new Error(config.repositories.length
        ? `Name the repository with --repo; the project tracks ${config.repositories.join(", ")}`
        : "Add a repository to the project's Git/PR sync settings first");
      repo = config.repositories[0]!;
    }
    const commit = sha.toLowerCase();
    db.transaction(() => {
      const old = rowOf(taskId);
      if (old && old.sha === commit && old.repository === repo && old.project_id === task.projectId) return;
      const gone = cardGone(db, { task_id: taskId, project_id: task.projectId });
      if (gone) throw new Error(`The card is ${gone}; nothing to wait for`);
      db.prepare("DELETE FROM commit_watches WHERE task_id=?").run(taskId);
      db.prepare("INSERT INTO commit_watches(id, task_id, project_id, repository, sha, registered_at, state, detail) VALUES (?, ?, ?, ?, ?, ?, 'unchecked', '{}')")
        .run(randomUUID(), taskId, task.projectId, repo, commit, iso());
    })();
    publish({ task_id: taskId, project_id: task.projectId });
    return get(taskId)!;
  }

  function clear(taskId: string): boolean {
    const task = requireTask(taskId);
    const removed = db.prepare("DELETE FROM commit_watches WHERE task_id=?").run(taskId).changes > 0;
    if (removed) publish({ task_id: taskId, project_id: task.projectId });
    return removed;
  }

  function stop(row: WatchRow, reason: NonNullable<CommitWatch["stopped"]>) {
    db.transaction(() => {
      db.prepare("UPDATE commit_watches SET stopped=? WHERE id=?").run(reason, row.id);
      // A finished lifetime still owes its notices; a card that moved on does not.
      if (reason !== "expired") db.prepare("UPDATE commit_deliveries SET state='canceled', next_at=NULL WHERE watch_id=? AND state='pending'").run(row.id);
    })();
    publish(row);
  }

  /** A notice belongs to the card's lead at this moment. Without one it is recorded on the card, and nothing forwards it later. */
  function emit(row: WatchRow, onceKey: string, body: string) {
    db.transaction(() => {
      const lead = currentLead(db, row.task_id) ?? null;
      const added = db.prepare("INSERT OR IGNORE INTO commit_deliveries(id, watch_id, once_key, body, state, thread_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(randomUUID(), row.id, onceKey, body, lead ? "pending" : "canceled", lead, iso()).changes > 0;
      if (!added) return;
      // A result or the deadline makes a "not started" that is still unsent stale.
      if (onceKey !== "no_start") db.prepare("UPDATE commit_deliveries SET state='canceled', next_at=NULL WHERE watch_id=? AND once_key='no_start' AND state='pending'").run(row.id);
      if (!lead) cardComment(db, row.task_id, `${body} ${NO_LEAD}`, iso());
    })();
  }

  function resultText(row: WatchRow, key: string, judged: Judgement) {
    const { detail } = judged;
    const scope = detail.required
      ? `${detail.total} required check${detail.total === 1 ? "" : "s"}`
      : `no required checks are configured, so all ${detail.total} push run${detail.total === 1 ? "" : "s"} of the default branch were judged`;
    const outcome = judged.state === "failed" ? `build failed: ${detail.failed.join(", ")} (${scope})` : `build passed (${scope})`;
    return `${head(row, key)} ${outcome}. ${commitUrl(row)}`;
  }

  /** Save one read, or why there is none, and record whatever notice it makes due; a replaced or stopped watch is left alone. */
  function record(id: string, read: Judgement | { error: string }) {
    db.transaction(() => {
      const row = db.prepare<[string], WatchRow>("SELECT * FROM commit_watches WHERE id=? AND stopped IS NULL").get(id);
      if (!row || cardGone(db, row)) return;
      const task = tasks.getTask(row.task_id)!;
      const now = Date.now(), age = now - Date.parse(row.registered_at);
      let { candidate, candidate_at: candidateAt, reported } = row;
      if ("error" in read) {
        db.prepare("UPDATE commit_watches SET error=? WHERE id=?").run(read.error, id);
      } else {
        if ("key" in read) {
          if (candidate !== read.key) { candidate = read.key; candidateAt = iso(now); }
          else if (reported !== read.key && now - Date.parse(candidateAt!) >= COMMIT_WATCH.settleMs) {
            reported = read.key;
            emit(row, `result:${read.key}`, resultText(row, task.key, read));
          }
        } else if (read.state !== "indeterminate") candidate = candidateAt = null;
        db.prepare("UPDATE commit_watches SET state=?, detail=?, error=NULL, observed_at=?, candidate=?, candidate_at=?, reported=? WHERE id=?")
          .run(read.state, JSON.stringify(read.detail), iso(now), candidate, candidateAt, reported, id);
      }
      db.prepare("UPDATE commit_watches SET next_poll_at=? WHERE id=?")
        .run(iso(now + (reported !== null && reported === candidate ?COMMIT_WATCH.rerunPollMs : COMMIT_WATCH.pollMs)), id);
      if (reported !== null) return;
      if (age >= COMMIT_WATCH.noStartMs && age < COMMIT_WATCH.deadlineMs && !("error" in read) && read.state === "no_runs")
        emit(row, "no_start", `${head(row, task.key)}: no build has started ${COMMIT_WATCH.noStartMs / MINUTE} minutes after registration. Work Board keeps watching. ${commitUrl(row)} ${COMMIT_BUILD_SCOPE}`);
      // A complete build that only waits for its confirming read is neither unfinished nor unknown.
      if (age < COMMIT_WATCH.deadlineMs || (!("error" in read) && "key" in read)) return;
      deadline(row, task.key, "error" in read ? { state: "indeterminate", waiting: [], reason: read.error } : { state: read.state, waiting: read.detail.waiting, reason: read.detail.reason });
    })();
  }

  /** The one notice a watch without a result owes after the deadline, from what is last known of the build. */
  function deadline(row: WatchRow, key: string, last: { state: CommitWatch["state"]; waiting: string[]; reason?: string }) {
    const hours = COMMIT_WATCH.deadlineMs / (60 * MINUTE);
    if (last.state === "pending") {
      emit(row, "deadline", `${head(row, key)}: the build has not finished ${hours} hours after registration; waiting for ${last.waiting.join(", ")}. Work Board keeps watching. ${commitUrl(row)}`);
    } else if (!db.prepare("SELECT 1 FROM commit_deliveries WHERE watch_id=? AND accepted_at IS NOT NULL").get(row.id)) {
      // Only a notice the lead has taken stands for this one: a queued one may still leave the queue unread.
      emit(row, "deadline", `${head(row, key)}: could not determine the build result ${hours} hours after registration (last state: ${last.state}; ${(last.reason ?? "no run was seen").replace(/\s+/g, " ")}). Work Board keeps watching. ${commitUrl(row)}`);
    }
  }

  /** A due watch the pass had no time to read: its deadline does not wait for GitHub, and it keeps its place for the next pass. */
  function unread(row: WatchRow) {
    if (row.reported !== null || Date.now() - Date.parse(row.registered_at) < COMMIT_WATCH.deadlineMs || cardGone(db, row)) return;
    deadline(row, tasks.getTask(row.task_id)!.key, {
      state: row.error ? "indeterminate" : row.state,
      waiting: (JSON.parse(row.detail) as Partial<Detail>).waiting ?? [],
      reason: row.error ?? "GitHub could not be read in time",
    });
  }

  /**
   * Read every due watch once, until `signal` aborts. A read the time budget cut off counts as a failed one, so its watch moves behind
   * the others; a `shutdown` records nothing.
   */
  async function poll(client: GithubClient, signal: AbortSignal, shutdown?: AbortSignal) {
    for (const row of db.prepare<[], WatchRow>("SELECT * FROM commit_watches WHERE stopped IS NULL").all()) {
      const gone = cardGone(db, row);
      if (gone) stop(row, gone);
      else if (Date.now() - Date.parse(row.registered_at) >= COMMIT_WATCH.lifetimeMs) stop(row, "expired");
    }
    const due = db.prepare<[string], WatchRow>("SELECT * FROM commit_watches WHERE stopped IS NULL AND (next_poll_at IS NULL OR next_poll_at <= ?) ORDER BY next_poll_at, registered_at").all(iso());
    const configs = new Map<string, GitSyncConfig>();
    for (const row of due) {
      if (shutdown?.aborted) return;
      if (signal.aborted) {
        unread(row);
        continue;
      }
      let config = configs.get(row.project_id);
      if (!config) configs.set(row.project_id, config = data.config(row.project_id));
      if (!config.enabled) continue;
      let read: Judgement | { error: string };
      try {
        if (!config.repositories.includes(row.repository)) read = { error: "the repository is no longer configured for this project" };
        else if (!client.commitState) read = { error: "commit builds cannot be read" };
        else read = judgeCommit(await client.commitState(row.repository, row.sha, config.requiredChecks));
      } catch (error) {
        if (shutdown?.aborted) return;
        read = { error: signal.aborted ? "GitHub could not be read in time" : error instanceof GithubError ? error.message : "GitHub synchronization unavailable" };
        if (!signal.aborted && !(error instanceof GithubError)) bb.log.warn(`Commit build read of ${row.repository}@${row.sha.slice(0, 7)} failed: ${errorMessage(error)}`);
      }
      record(row.id, read);
      publish(row);
    }
  }

  const update = (id: string, from: DeliveryRow["state"], fields: Partial<DeliveryRow>) => {
    const columns = Object.keys(fields) as (keyof DeliveryRow)[];
    return db.prepare(`UPDATE commit_deliveries SET ${columns.map((column) => `${column}=?`).join(",")} WHERE id=? AND state=?`)
      .run(...columns.map((column) => fields[column]), id, from).changes > 0;
  };

  /** Whether a notice not known to be sent is no longer owed: the card moved on, its lead changed, or it says too little by now. */
  const dropped = (row: DeliveryRow, watch: WatchRow) =>
    over(db, watch) !== null || currentLead(db, watch.task_id) !== row.thread_id ||
    (row.once_key === "no_start" && db.prepare("SELECT 1 FROM commit_deliveries WHERE watch_id=? AND once_key<>'no_start'").get(row.watch_id) !== undefined);

  const cancel = (row: DeliveryRow, from: DeliveryRow["state"]) => void update(row.id, from, { state: "canceled", next_at: null, cursor: null });

  /** The recipient can take no message any more: the card keeps the notice once. */
  function keepOnCard(row: DeliveryRow, taskId: string, from: DeliveryRow["state"], why: string) {
    db.transaction(() => {
      if (update(row.id, from, { state: "canceled", next_at: null, error: why })) cardComment(db, taskId, `${row.body} ${why}`, iso());
    })();
  }

  async function deliver(row: DeliveryRow, watch: WatchRow) {
    if (dropped(row, watch)) return cancel(row, "pending");
    if (!data.config(watch.project_id).enabled) return;
    const threadId = row.thread_id!;
    try {
      const thread = await bb.sdk.threads.get({ threadId }).catch((error: unknown) => {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found") return null;
        throw error;
      });
      if (!thread || thread.archivedAt != null || thread.deletedAt != null) return keepOnCard(row, watch.task_id, "pending", NO_LEAD);
      // A stopping session comes back.
      if (thread.status === "stopping") return;
    } catch (error) {
      return void update(row.id, "pending", { error: errorMessage(error), next_at: later(1) });
    }
    const attempt = row.attempts + 1, marker = commitMarker(row.id, attempt);
    // The row stays `pending` until the transport write, so a restart before it retries; from the write on it is searched for first.
    let writing = false;
    const wanted = () => {
      const now = db.prepare<[string], { state: DeliveryRow["state"]; attempts: number }>("SELECT state, attempts FROM commit_deliveries WHERE id=?").get(row.id);
      const current = db.prepare<[string], WatchRow>("SELECT * FROM commit_watches WHERE id=?").get(watch.id);
      return now?.state === "pending" && now.attempts === row.attempts && current !== undefined && !dropped(row, current);
    };
    const onWrite = () => {
      writing = update(row.id, "pending", { state: "sending", attempts: attempt, attempted_at: iso(), next_at: null, cursor: null, error: null });
    };
    let receipt: Receipt;
    try {
      receipt = await deliverWithReceipt(bb, threadId, row.body, marker, { fresh: true, distinctSkip: true, guard: wanted, onWrite });
    } catch (error) {
      receipt = { outcome: "unknown", error: errorMessage(error) };
    }
    // Every update names the state it expects, so a notice the dispatch gate withdrew meanwhile keeps its new state.
    const from = writing ? "sending" : "pending";
    if (receipt.outcome === "appended" || receipt.outcome === "queued" || receipt.outcome === "inline") update(row.id, from, { state: "sent", accepted_at: receipt.outcome === "inline" ? iso() : null });
    // Refused before the write: the watch, the card or the lead changed, so the next pass decides again.
    else if (receipt.outcome === "failed" && receipt.skipped) return;
    else if (receipt.outcome === "failed" && receipt.terminal) keepOnCard(row, watch.task_id, from, `Not delivered to ${threadId}: ${receipt.error}.`);
    else if (receipt.outcome === "failed") update(row.id, from, { state: "pending", attempts: attempt, error: receipt.error, next_at: later(attempt) });
    // Nothing was written: an unanswered check before the send is retried.
    else if (!writing) update(row.id, "pending", { attempts: attempt, error: receipt.outcome === "unknown" ? receipt.error : null, next_at: later(attempt) });
    else update(row.id, "sending", { state: "unknown", error: receipt.outcome === "unknown" ? receipt.error : "Awaiting the accepted-input event" });
  }

  /**
   * Settle a notice a restart or a lost reply left half-sent, from its marker in the recipient's queue or history. It is owed again when
   * a complete search still finds it nowhere `resendMs` after the write, or the history stays unreadable for `unreadableMs`; should the
   * old attempt surface after all, the dispatch gate refuses it.
   */
  async function reconcile(row: DeliveryRow, watch: WatchRow) {
    const cursor = row.cursor ? JSON.parse(row.cursor) as HistoryCursor : {};
    const search = await searchAttentionMarker(bb, row.thread_id!, commitMarker(row.id, row.attempts), row.attempted_at ?? undefined, cursor);
    if (search.receipt) return void update(row.id, row.state, { state: "sent", error: null, cursor: null, accepted_at: search.receipt.outcome === "inline" ? iso() : null });
    const age = Date.now() - Date.parse(row.attempted_at!);
    const absent = search.complete && !search.cursor.gaps?.length && age >= COMMIT_WATCH.resendMs;
    // Reads that have failed ever since the first failure of the streak; one that succeeds drops it.
    const errors = search.error === undefined ? undefined : { count: (cursor.errors?.count ?? 0) + 1, since: cursor.errors?.since ?? iso(), last: search.error };
    const unreadable = errors !== undefined && Date.now() - Date.parse(errors.since) >= COMMIT_WATCH.unreadableMs;
    // A request in the history carries the marker only after the host took the send, whether or not a turn has accepted it.
    if (!search.cursor.hit && (absent || unreadable)) {
      if (dropped(row, watch)) return cancel(row, row.state);
      return void update(row.id, row.state, { state: "pending", cursor: null, next_at: later(row.attempts), error: "Not found with the recipient; sending again" });
    }
    // After a day the history is only read less often.
    update(row.id, row.state, { state: "unknown", cursor: JSON.stringify({ ...search.cursor, ...(errors ? { errors } : {}) }), error: search.error ?? row.error ?? "Interrupted before the outcome was known", next_at: age < DAY ? null : iso(Date.now() + BACKOFF_CAP_MS) });
  }

  /**
   * Learn whether the lead took a queued "not started", while the two-hour notice still depends on it. A row found in no queue and no
   * history left the queue unread, and stays unaccepted.
   */
  async function confirm() {
    const rows = db.prepare<[], DeliveryRow>(
      `SELECT d.* FROM commit_deliveries d JOIN commit_watches w ON w.id=d.watch_id
       WHERE d.once_key='no_start' AND d.state='sent' AND d.accepted_at IS NULL AND w.stopped IS NULL AND w.reported IS NULL
       AND NOT EXISTS(SELECT 1 FROM commit_deliveries o WHERE o.watch_id=w.id AND o.once_key='deadline')`,
    ).all();
    for (const row of rows) {
      try {
        const search = await searchAttentionMarker(bb, row.thread_id!, commitMarker(row.id, row.attempts), row.attempted_at ?? undefined, row.cursor ? JSON.parse(row.cursor) as HistoryCursor : {});
        if (search.receipt?.outcome === "inline") update(row.id, "sent", { accepted_at: iso(), cursor: null });
        else if (!search.receipt) update(row.id, "sent", { cursor: JSON.stringify(search.cursor) });
      } catch (error) {
        bb.log.warn(`Commit build notice ${row.id} was not confirmed: ${errorMessage(error)}`);
      }
    }
  }

  async function drain() {
    const rows = db.prepare<[string], DeliveryRow>(
      "SELECT * FROM commit_deliveries WHERE state IN ('pending','sending','unknown') AND (next_at IS NULL OR next_at <= ?) ORDER BY created_at, id",
    ).all(iso());
    for (const row of rows) {
      const watch = db.prepare<[string], WatchRow>("SELECT * FROM commit_watches WHERE id=?").get(row.watch_id);
      if (!watch) continue;
      try {
        // Passes run one at a time, so a `sending` row is one a restart interrupted.
        if (row.state === "pending") await deliver(row, watch);
        else await reconcile(row, watch);
      } catch (error) {
        bb.log.warn(`Commit build notice ${row.id} failed: ${errorMessage(error)}`);
      }
    }
  }

  // One pass at a time, so a watch is never read, and a notice never claimed, twice at once.
  let chain: Promise<void> = Promise.resolve();
  function run(client: GithubClient, signal: AbortSignal, shutdown?: AbortSignal): Promise<void> {
    // Acceptance is read before the pass that may decide the two-hour notice.
    chain = chain.then(async () => { await confirm(); await poll(client, signal, shutdown); await drain(); })
      .catch((error: unknown) => bb.log.warn(`Commit build watch failed: ${errorMessage(error)}`));
    return chain;
  }

  return { get, watch, clear, run };
}
