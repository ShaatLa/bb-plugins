import { z } from "zod";
import { managerOf } from "../queue/store";
import type { BbPluginApi, ExperimentalPluginRpcHandlerContext, PluginRpcHandlers } from "@get-bb/plugin-sdk";
import { environmentPullRequests } from "./environment-prs";
import { moveCardsToReview } from "./review-moves";
import type { TasksApiStore } from "../api";
import type { tasksRpcContract } from "../shared/contract";
import { publishProjectsChanged, publishTasksChanged } from "../api";
import { DEFAULT_TASK_STATUSES } from "../shared/statuses";
import { getWorkflowPolicy } from "../shared/workflow-policy";
import {
  gitSyncConfigSchema,
  watchesDeploymentBase,
  repositorySchema,
  parsePrUrl,
  prIdentity,
  prLinkSchema,
  observationDue,
  observationStale,
  observationTtl,
  settledSpreadMs,
  type PrLink,
  type PrSnapshot,
  STALE_GIT_CONFIG,
} from "../shared/git-sync";
import { createGitSyncStore } from "./store";
import { errorMessage } from "../shared/errors";
import { pairRemoval, prEventService, prEventSettings, queueDeparture, recordPrEvents } from "./events";
import { markPauseEvents } from "../pause/returners";
import { planDebtService } from "../plan-debt/service";
import { createCommitWatchService } from "./commit-watch";
import { hasPlanDebtEvent } from "../plan-debt/store";
import {
  createGithubClient,
  githubToken,
  type GithubClient,
  GithubDeferred,
  GithubError,
  type QueueRemoval,
} from "./github";
import { createGithubHttpCache } from "./http-cache";

const SYNC_DEADLINE_MS = 4 * 60_000;
// No new PR starts after this, so the pass ends on its own before the hard deadline cuts a fetch.
const SYNC_BUDGET_MS = SYNC_DEADLINE_MS - 60_000;
// A due PR that has waited this long goes first within its class (scheduled) or the whole pass (forced), oldest first.
const LEAD_MS = 15 * 60_000;
// One budget per run for the post-merge sweep, shared by every project, so the next run's PR refresh is never held.
const SWEEP_BUDGET_MS = 45_000;
// How long a pause waits for the PR state read before it: past this it is set without the answer.
const PAUSE_READ_MS = 10_000;
// Snapshot reads of one project in flight at once; commits still happen in due order, one read per PR.
const SNAPSHOT_READS = 4;

/** `failures`: required PR snapshot requests that failed for a non-permission reason; `tolerated`: optional lookups and permission refusals. */
type SyncResult = { checked: number; errors: string[]; deferred: number; failures: number; tolerated: number; timedOut: boolean; report?: PassReport };
/** The forced refresh of a project in progress: `members` is every PR it ever held, `remaining` the unread ones. */
type Cohort = { fingerprint: string; startedAt: number; members: Set<string>; remaining: Set<string> };
// A cohort older than this is dropped, so a manual Sync long after an unfinished one reads fresh data.
const COHORT_TTL_MS = 60 * 60_000;
/** Where a pass spent its time and requests; counts and times only. */
type PassReport = { phases: Record<string, number>; listingRequests: number; requests: number | undefined; authenticated304s: number | undefined; eligible: number; pruned: number; backstop: number };

/** `snapshotReads`: how many PR snapshot reads of one project may be in flight at once. */
type ServiceOptions = { snapshotReads?: number };
const services = new WeakMap<
  TasksApiStore,
  ReturnType<typeof createGitSyncService>
>();
export function gitSyncService(
  bb: BbPluginApi,
  store: TasksApiStore,
  clientOverride?: GithubClient,
  options?: ServiceOptions,
) {
  let service = services.get(store);
  if (!service) {
    service = createGitSyncService(bb, store, clientOverride, options);
    services.set(store, service);
  }
  return service;
}
export function createGitSyncService(
  bb: BbPluginApi,
  store: TasksApiStore,
  clientOverride?: GithubClient,
  options: ServiceOptions = {},
) {
  const snapshotReads = options.snapshotReads ?? SNAPSHOT_READS;
  const db = bb.storage.database();
  const data = createGitSyncStore(db);
  const events = prEventService(bb, store.tasks);
  const commits = createCommitWatchService(bb, store.tasks);
  const controller = new AbortController();
  bb.onDispose(() => controller.abort());
  let tokenAt = 0;
  let tokenPromise: Promise<string | undefined> | undefined;
  const github = createGithubClient({
    persistentCache: createGithubHttpCache(db),
    signal: controller.signal,
    // Everything this service sends on a schedule is background traffic; only an explicit request opts out (see `syncProject`).
    priority: "background",
    token: () => {
      if (!tokenPromise || Date.now() - tokenAt > 15_000) {
        tokenAt = Date.now();
        tokenPromise = githubToken(controller.signal);
      }
      return tokenPromise;
    },
  });
  let pausedLogAt = 0, quotaLoggedAt = Date.now();
  const pending = new Map<string, Promise<SyncResult>>();
  const discovery = new Map<
    string,
    { at: number; promise: ReturnType<GithubClient["discover"]> }
  >();
  const deadlineWarnings = new Map<string, number>();
  // When a forced pass first left a PR unread, by project and PR, so repeated forced passes promote it in bounded time.
  const forcedWaiting = new Map<string, number>();
  // The unfinished part of a forced refresh, by project: a forced pass works through it across budget stops instead of rereading
  // what an earlier pass of the same cohort already read. It is rebuilt when it drains or the configuration changes.
  const forcedCohorts = new Map<string, Cohort>();
  // PRs a manual link asked to have read first, by project. A pass takes the whole set when it starts, so a request expedites at most one pass.
  const requested = new Map<string, Set<string>>();
  // A refresh that arrived during a pass, or after it, runs as one ordinary pass; its own errors are logged, never thrown.
  const followUp = (projectId: string) => {
    if (!requested.get(projectId)?.size || pending.has(projectId)) return;
    if (controller.signal.aborted || !store.tasks.getProject(projectId) || !data.config(projectId).enabled) { requested.delete(projectId); return; }
    void syncProject(projectId).catch((error: unknown) => bb.log.warn(`Git sync follow-up for project ${projectId} failed: ${errorMessage(error)}`));
  };
  const requireTask = (taskId: string) => {
    const task = store.tasks.getTask(taskId);
    if (!task) throw new Error("Task not found");
    return task;
  };
  const requireProject = (projectId: string) => {
    const project = store.tasks.getProject(projectId);
    if (!project) throw new Error("Project not found");
    return project;
  };
  const publishPrs = (projectId: string, tasks: Iterable<string>) => {
    const affected = new Set(tasks), ids = [...affected];
    // A predecessor PR refresh also invalidates advice on its dependents, without broad board refreshes.
    for (let offset = 0; offset < ids.length; offset += 500) {
      const batch = ids.slice(offset, offset + 500);
      for (const row of db.prepare<string[], { taskId: string }>(`SELECT DISTINCT task_id AS taskId FROM task_dependencies WHERE blocking_task_id IN (${batch.map(() => "?").join(",")})`).all(...batch)) affected.add(row.taskId);
    }
    for (const taskId of affected) bb.realtime.publish("prs:changed", { taskId, projectId });
  };
  const publishProjectPrs = (projectId: string) => publishPrs(projectId, data.linksForProject(projectId).map(link => link.taskId));
  const remember = (
    taskId: string,
    url: string,
    source: PrLink["source"],
    manual?: { role: PrLink["role"]; part: string | null; ownerThreadId?: string },
  ) => {
    const task = requireTask(taskId);
    const address = parsePrUrl(url);
    if (!data.config(task.projectId).repositories.includes(address.repository))
      throw new Error(
        "Add this repository to the project's Git/PR sync settings first",
      );
    const old = data
      .links(taskId)
      .find((link) => prIdentity(link) === prIdentity(address));
    if (old && !manual) return old;
    const now = new Date().toISOString();
    const link = data.saveLink(
      prLinkSchema.parse({
        ...address,
        url: `https://github.com/${address.repository}/pull/${address.number}`,
        taskId,
        source,
        role: manual?.role ?? "related",
        part: manual?.part ?? null,
        confirmed: Boolean(manual),
        excluded: false,
        // Only an explicit designation sets the owner; a plain relink keeps it.
        ...((manual?.ownerThreadId ?? old?.ownerThreadId) ? { ownerThreadId: manual?.ownerThreadId ?? old?.ownerThreadId } : {}),
        remoteId: old?.remoteId ?? null,
        createdAt: old?.createdAt ?? now,
        updatedAt: now,
      }),
    );
    publishProjectPrs(task.projectId);
    return link;
  };
  type Config = ReturnType<typeof data.config>;
  async function queueRemoval(projectId: string, config: Config, snapshot: PrSnapshot, reader: GithubClient, current: () => boolean) {
    // The timeline is read only when a known queue entry is gone, so ordinary polls cost no extra request.
    const departure = config.enabled && prEventSettings(db, projectId).events === "on" ? queueDeparture(db, projectId, snapshot) : null;
    // Undefined: no departure to report, which includes a paired merge-generated removal; null: the reason is unknown.
    let removal: QueueRemoval | null | undefined;
    if (departure) {
      try {
        const paired = reader.queueTimeline ? pairRemoval(await reader.queueTimeline(snapshot.repository, snapshot.number), departure.enqueuedAt, snapshot.observedAt) : null;
        const merge = paired?.reason?.toLowerCase() === "merged";
        removal = merge ? undefined : paired && { id: paired.id, createdAt: paired.createdAt, reason: paired.reason };
        if (current() && removal && paired?.beforeCommit && reader.failedChecks && /^failed[ _]checks$/i.test(removal.reason ?? "")) {
          // The rollup only adds detail: without it the message still carries the reason and the time.
          try {
            const failed = await reader.failedChecks(snapshot.repository, paired.beforeCommit);
            if (failed) removal.failed = failed;
            else bb.log.warn(`Merge queue removal of ${prIdentity(snapshot)}: commit ${paired.beforeCommit} has no check rollup`);
          } catch (error) {
            if (error instanceof GithubDeferred) throw error;
            bb.log.warn(`Merge queue removal of ${prIdentity(snapshot)}: failed checks unreadable: ${errorMessage(error)}`);
          }
        }
      } catch (error) {
        // A deferred lookup is not an unknown reason: the whole PR read waits, so the departure is seen again next pass.
        if (error instanceof GithubDeferred) throw error;
        bb.log.warn(`Merge queue removal lookup for ${prIdentity(snapshot)} failed: ${errorMessage(error)}`);
        removal = null;
      }
    }
    return removal;
  }

  function saveObservation(projectId: string, config: Config, link: PrLink, snapshot: PrSnapshot,
    previous: PrSnapshot | null, removal: QueueRemoval | null | undefined, renamed: (config: Config) => void) {
    if (watchesDeploymentBase(config, snapshot.baseBranch) && !snapshot.coverage.length &&
        snapshot.mergeSha && snapshot.mergeSha === previous?.mergeSha)
      snapshot.coverage = previous.coverage.filter(({ workflow }) => config.postMergeWorkflows.includes(workflow));
    const delivers = store.transaction(() => {
      data.saveSnapshot(projectId, link, snapshot);
      // A merge a pause waits for is on record before its own message can start a turn.
      markPauseEvents(db, projectId);
      if (snapshot.repository !== link.repository) {
        config = data.setConfig(projectId, {
          ...config,
          repositories: [...new Set(config.repositories.map((repo) => repo === link.repository ? snapshot.repository : repo))],
        });
        renamed(config);
        publishProjectsChanged(bb, projectId);
      }
      return recordPrEvents(db, store.tasks, { projectId, config, snapshot, ...(removal !== undefined ? { removal } : {}) });
    });
    if (delivers) void events.drain();
  }

  // A read owns its project slot and PR identity until its result is committed or abandoned.
  const activeReads = new Map<string, Map<string, Promise<void>>>();
  const waitingTargets = new Map<string, number>();
  const targetKey = (projectId: string, identity: string) => `${projectId} ${identity}`;
  function claimRead(projectId: string, identity: string) {
    const active = activeReads.get(projectId) ?? new Map<string, Promise<void>>();
    if (active.has(identity) || active.size >= snapshotReads) return null;
    let done!: () => void;
    const completion = new Promise<void>((resolve) => { done = resolve; });
    active.set(identity, completion);
    activeReads.set(projectId, active);
    return () => {
      if (active.get(identity) !== completion) return;
      active.delete(identity);
      if (!active.size) activeReads.delete(projectId);
      done();
    };
  }

  /** The PRs the manual pauses of a project still wait for: no recorded event, the deadline ahead. */
  const awaitedPrs = (projectId: string) => db.prepare<[string, string], { taskId: string; identity: string }>(
    "SELECT x.task_id AS taskId, x.wait_pr AS identity FROM task_pauses x JOIN tasks t ON t.id=x.task_id WHERE t.project_id=? AND x.signal='manual' AND x.wait_pr IS NOT NULL AND x.cleared_at IS NULL AND x.until>?").all(projectId, new Date().toISOString())
    .map((row) => {
      const [repository = "", number] = row.identity.slice("github:github.com:".length).split("#");
      return { ...row, repository, number: Number(number) };
    });
  /** A PR to read that no link of the card names. It is never stored. */
  const unlinked = (taskId: string, repository: string, number: number): PrLink => {
    const now = new Date().toISOString();
    return prLinkSchema.parse({ repository, number, url: `https://github.com/${repository}/pull/${number}`, taskId, source: "manual", role: "related", part: null, confirmed: false, excluded: false, remoteId: null, createdAt: now, updatedAt: now });
  };

  async function syncProject(
    projectId: string,
    force = false,
  ): Promise<SyncResult> {
    if (pending.has(projectId)) return pending.get(projectId)!;
    const expedited = requested.get(projectId) ?? new Set<string>();
    requested.delete(projectId);
    // A run that never settles (an SDK or network await that hangs) must not block every later sync.
    const run = new AbortController();
    // A forced pass is a person asking for fresh data now: it draws on the quota without the background reserve.
    const client = clientOverride ?? github.withSignal(run.signal, force ? "foreground" : "background");
    const urgent = force ? client : clientOverride ?? github.withSignal(run.signal, "foreground");
    const startedAt = Date.now();
    let phase = "start", phaseAt = startedAt, listingRequests = 0, eligible = 0, pruned = 0, backstop = 0;
    const timings: Record<string, number> = {};
    // Time is charged to the phase it was spent in, whichever way the pass ends.
    const enter = (next: string) => {
      const at = Date.now();
      timings[phase] = (timings[phase] ?? 0) + at - phaseAt;
      phase = next;
      phaseAt = at;
    };
    let cohort: Cohort | undefined;
    // Gives back the attempt bookkeeping of reads that never committed. It runs once, from whichever ends the pass first: the pass itself
    // or the hard deadline, which frees the project for the next pass before the abandoned operation unwinds, so a late cleanup must not write.
    let released = false;
    let releaseReads: (abandoned: boolean) => void = () => { released = true; };
    let fingerprint: string | undefined;
    let checked = 0, deferred = 0, failures = 0, tolerated = 0, filesChanged = false, published = false;
    const errors: string[] = [];
    // The quota guard refused a background request: the rest of the pass waits for the next one, with nothing recorded as failed.
    let paused: GithubDeferred | undefined;
    // A changed head can change other tasks' overlaps; otherwise only refreshed PRs need an update.
    const refreshed = new Set<string>();
    let projectLinks: PrLink[] = [];
    const linksByPr = new Map<string, PrLink[]>();
    // Our own deadline abort does not block publishing committed work; dispose, deletion and config changes do.
    const live = () =>
      !controller.signal.aborted &&
      fingerprint !== undefined &&
      Boolean(store.tasks.getProject(projectId)) &&
      JSON.stringify(data.config(projectId)) === fingerprint;
    const current = () => live() && !run.signal.aborted;
    const finish = (extra: string[] = []): SyncResult => {
      enter(phase);
      return { checked, errors: [...new Set([...extra, ...errors])], deferred, failures, tolerated, timedOut: false, report: { phases: { ...timings }, listingRequests, requests: client.requests && (client.requests() + (urgent === client ? 0 : urgent.requests?.() ?? 0)),
        authenticated304s: client.authenticated304s && (client.authenticated304s() + (urgent === client ? 0 : urgent.authenticated304s?.() ?? 0)), eligible, pruned, backstop } };
    };
    const flush = () => {
      if (published || !live()) return;
      published = true;
      if (filesChanged) publishPrs(projectId, projectLinks.map((link) => link.taskId));
      else {
        const linked = new Set([...refreshed].flatMap((identity) => (linksByPr.get(identity) ?? []).filter((link) => !link.excluded).map((link) => link.taskId)));
        if (linked.size) publishPrs(projectId, linked);
      }
    };
    const operation = (async () => {
      const project = requireProject(projectId);
      let config = data.config(projectId);
      fingerprint = JSON.stringify(config);
      if (force)
        for (const repository of config.repositories)
          discovery.delete(`${repository}:${config.lookbackDays}`);
      if (!current()) return finish();
      data.attempted(projectId);
      const report = (repository: string, error: unknown) =>
        `${repository}: ${error instanceof GithubError ? error.message : "GitHub synchronization unavailable; retry later"}`;
      // Pairs already linked need no remember() call: it would only re-read the card's links to return them.
      const known = data.linkKeys(projectId);
      const discovered = (taskId: string, url: string, source: PrLink["source"]) => {
        const key = `${taskId} ${prIdentity(parsePrUrl(url))}`;
        if (known.has(key)) return;
        remember(taskId, url, source);
        known.add(key);
      };
      const tasks = store.tasks.listTasks({ projectId });
      const aliases = db
        .prepare<[string], { prefix: string }>(
          "SELECT DISTINCT a.prefix FROM task_key_aliases a JOIN tasks t ON t.id=a.task_id WHERE t.project_id=?",
        )
        .all(projectId)
        .map((row) => row.prefix);
      const prefixes = [...new Set([project.prefix, ...aliases])].map(
        (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      );
      const pattern = new RegExp(
        `(?<![\\p{L}\\p{N}_])(?:${prefixes.join("|")})-[1-9][0-9]*(?![\\p{L}\\p{N}_])`,
        "giu",
      );
      const referencedTaskIds = (text: string) => {
        const ids = new Set<string>();
        for (const match of text.matchAll(pattern)) {
          const task = store.tasks.getTaskByKey(match[0].toUpperCase());
          if (task?.projectId === projectId) ids.add(task.id);
        }
        return ids;
      };
      enter("title discovery");
      // Repositories whose scan reached the end of both listings: only these can show that a PR is outside the window.
      const inventory = new Map<string, Set<string>>();
      const listed = new Map<string, { updatedAt: string; state: "open" | "closed" }>();
      if (config.titleDiscovery)
        for (const repository of config.repositories) {
          try {
            const key = `${repository}:${config.lookbackDays}`;
            let scan = discovery.get(key), mine = false;
            if (!scan || Date.now() - scan.at > 30_000) {
              mine = true;
              scan = {
                at: Date.now(),
                promise: client.discover(repository, config.lookbackDays),
              };
              const created = scan;
              scan.promise.then(() => {
                if (current()) discovery.set(key, created);
              }, () => {});
            }
            const pulls = await scan.promise;
            if (!current()) return finish(["Configuration changed; retry sync"]);
            for (const pr of pulls) {
              listed.set(prIdentity({ repository, number: pr.number }), { updatedAt: pr.updated_at, state: pr.state });
              for (const taskId of referencedTaskIds(pr.title))
                discovered(taskId, pr.html_url, "title");
            }
            // Only a scan this pass started cost requests here; a shared one was paid for by the pass that began it.
            if (mine) listingRequests += pulls.requests ?? 0;
            if (pulls.complete === true) inventory.set(repository, new Set(pulls.map((pr) => prIdentity({ repository, number: pr.number }))));
            else if (pulls.complete === false) {
              // What was found is kept; the part not scanned is reported, and proves nothing about absence.
              if (pulls.error !== undefined) discovery.delete(key);
              if (pulls.error instanceof GithubDeferred) paused ??= pulls.error;
              else {
                tolerated++;
                errors.push(pulls.error === undefined ? `${repository}: Discovery stopped at its page bound; older PRs in the window were not scanned` : report(repository, pulls.error));
              }
            }
          } catch (error) {
            if (!current()) return finish();
            discovery.delete(`${repository}:${config.lookbackDays}`);
            if (error instanceof GithubDeferred) { paused ??= error; continue; }
            tolerated++;
            errors.push(report(repository, error));
          }
        }
      if (!current()) return finish();
      const environmentTasks = new Map<string, Set<string>>();
      if (config.repositories.length === 1) {
        const evidence = db.prepare<[string], { taskId: string; pr: number }>(
          `SELECT DISTINCT c.task_id AS taskId, json_extract(c.evidence, '$.pr') AS pr
           FROM comments c JOIN tasks t ON t.id=c.task_id
           WHERE t.project_id=? AND c.evidence IS NOT NULL AND json_extract(c.evidence, '$.pr') > 0`,
        ).all(projectId);
        for (const row of evidence) discovered(row.taskId, `https://github.com/${config.repositories[0]}/pull/${row.pr}`, "evidence");
      }
      enter("worker thread lookup");
      // Resolve each attached thread once, in bounded batches, while retaining persistent links on failure.
      const links = store.tasks.listTaskThreadsForTasks(tasks.map((task) => task.id));
      const ids = [...new Set(links.map((link) => link.threadId))];
      const environments = new Map<string, string>();
      for (let offset = 0; offset < ids.length && current(); offset += 200) {
        const batch = ids.slice(offset, offset + 200);
        try {
          const threads = await bb.sdk.threads.list({ threadIds: batch, limit: batch.length, includeHidden: true, signal: AbortSignal.any([controller.signal, run.signal]) });
          if (!current()) break;
          for (const thread of threads)
            if (thread.environmentId) environments.set(thread.id, thread.environmentId);
        } catch {
          tolerated++;
          /* Unavailable workers must not erase persistent links. */
        }
      }
      for (const link of links) {
        const environmentId = environments.get(link.threadId);
        if (!environmentId) continue;
        const members = environmentTasks.get(environmentId) ?? new Set<string>();
        members.add(link.taskId);
        environmentTasks.set(environmentId, members);
      }
      if (!current()) return finish();
      enter("environment PR read");
      const lookups = await environmentPullRequests(bb, environmentTasks.keys(), () => current());
      if (!current()) return finish();
      const references = new Map<string, Promise<string>>();
      for (const [environmentId, members] of environmentTasks) {
        const result = lookups.get(environmentId)!;
        if (result.outcome !== "available" || !current()) continue;
        try {
          const parsed = parsePrUrl(result.pullRequest.url);
          const identity = prIdentity(parsed);
          if (!config.repositories.includes(parsed.repository)) continue;
          let text = references.get(identity);
          if (!text) {
            text = client.referenceText(parsed.repository, parsed.number);
            references.set(identity, text);
          }
          const matching = referencedTaskIds(await text);
          if (!current()) return finish();
          // Shared workers are not evidence that a PR belongs to every attached task.
          for (const taskId of members)
            if (matching.has(taskId))
              discovered(taskId, result.pullRequest.url, "environment");
        } catch (error) {
          if (error instanceof GithubDeferred) { paused ??= error; continue; }
          tolerated++;
          /* Environment discovery is optional; direct PR links keep working. */
        }
      }
      // A pass abandoned at the hard deadline can resume here from an await that cannot be cancelled: it must not touch shared state.
      if (!current()) return finish();
      enter("PR snapshots");
      const unique = new Map<string, PrLink>();
      projectLinks = data.linksForProject(projectId);
      for (const link of projectLinks) {
        const identity = prIdentity(link);
        if (!linksByPr.has(identity)) linksByPr.set(identity, []);
        linksByPr.get(identity)!.push(link);
        if (!link.excluded && config.repositories.includes(link.repository)) unique.set(identity, link);
      }
      const attempts = data.attempts(projectId);
      // Merges whose SHA has not arrived keep being read only while the SHA can still produce a message: the `merged` notice of a merge
      // Work Board saw happen ("!"), or a configured deployment wait of a merge first seen inside its window.
      const eventsOn = config.enabled && prEventSettings(db, projectId).events === "on";
      const shaPending = new Map(eventsOn ? db.prepare<[string], { remoteId: string; marker: string; seenAt: string }>(
        "SELECT remote_id AS remoteId, merge_sha AS marker, merge_seen_at AS seenAt FROM pr_event_state WHERE project_id=? AND merge_sha IN ('?', '!') AND merge_seen_at IS NOT NULL",
      ).all(projectId).map((row) => [row.remoteId, row]) : []);
      const now = Date.now(), poll = config.pollMinutes * 60_000;
      const waitingDeployment = eventsOn ? data.waitingDeployments(projectId) : undefined;
      // A PR found only by title, which a complete current scan shows is neither open nor updated inside the lookback, is no longer
      // refreshed: its links and last snapshot stay. A link made any other way, a requested read and a merge whose SHA is still awaited
      // keep it (an armed deployment wait is swept on its own, with its saved deadline, so it needs no snapshots), and a repository without a complete scan this pass supplies no evidence at all.
      for (const [identity, link] of unique) {
        const scanned = inventory.get(link.repository);
        const last = attempts.get(identity);
        if (!scanned || scanned.has(identity) || expedited.has(identity) || shaPending.has(last?.remoteId ?? "")) continue;
        // The scan window is the lookback, but an open PR, or a merge still inside the post-merge window, is followed regardless.
        if (last?.state === "open" || last?.state === "draft") continue;
        if (last?.state === "merged" && last.mergedAt && now - Date.parse(last.mergedAt) <= config.postMergeDays * 86_400_000) continue;
        const eligibleLinks = (linksByPr.get(identity) ?? []).filter((item) => !item.excluded && config.repositories.includes(item.repository));
        if (!eligibleLinks.every((item) => item.source === "title" && !item.confirmed)) continue;
        unique.delete(identity);
        pruned++;
      }
      // A PR a pause waits for is read although no card links it, or only an excluded link does; with no eligible link it sends nothing and moves no card.
      for (const { taskId, identity, repository, number } of awaitedPrs(projectId)) {
        if (unique.has(identity) || !config.repositories.includes(repository)) continue;
        unique.set(identity, unlinked(taskId, repository, number));
      }
      eligible = unique.size;
      if (force) {
        const known = forcedCohorts.get(projectId);
        const resumed = known && known.fingerprint === fingerprint && known.remaining.size > 0 && now - known.startedAt < COHORT_TTL_MS;
        if (resumed) {
          for (const identity of known.remaining) if (!unique.has(identity)) known.remaining.delete(identity);
          // A PR that became eligible since the cohort began joins it.
          for (const identity of unique.keys()) if (!known.members.has(identity)) { known.members.add(identity); known.remaining.add(identity); }
        }
        // A drained or expired cohort, or one of another configuration, starts over with every eligible PR.
        cohort = resumed && known.remaining.size > 0 ? known : { fingerprint: fingerprint!, startedAt: now, members: new Set(unique.keys()), remaining: new Set(unique.keys()) };
        forcedCohorts.set(projectId, cohort);
        deferred = cohort.remaining.size;
      }
      // A PR that left eligibility (excluded, unlinked, repository removed) starts a fresh wait if it comes back.
      for (const key of forcedWaiting.keys())
        if (key.startsWith(`${projectId} `) && !unique.has(key.slice(projectId.length + 1))) forcedWaiting.delete(key);
      type Seen = Pick<PrSnapshot, "state" | "mergedAt" | "mergeSha" | "updatedAt" | "observedAt" | "coverage"> & { baseBranch: string | null };
      const due: { link: PrLink; tier: number; order: number; seen: Seen | null }[] = [];
      // Skips and order come from lightweight rows; full payloads are parsed only for PRs actually fetched.
      for (const link of unique.values()) {
        const attempt = attempts.get(prIdentity(link));
        const seen: Seen | null = attempt?.state && attempt.observedAt && !attempt.error
          ? { baseBranch: attempt.baseBranch, state: attempt.state, mergedAt: attempt.mergedAt, mergeSha: attempt.mergeSha, updatedAt: attempt.updatedAt ?? "", observedAt: attempt.observedAt, coverage: JSON.parse(attempt.coverage ?? "[]") }
          : null;
        // A requested PR (a manual link of an unread or failed one) goes ahead of all ordinary work, past its TTL and failure backoff.
        if (expedited.has(prIdentity(link))) { due.push({ link, tier: -1, order: attempt?.lastAttemptAt ?? 0, seen }); continue; }
        const delay = [300_000, 900_000, 3_600_000, 21_600_000][Math.min((attempt?.failureCount ?? 0) - 1, 3)];
        if (!force && attempt?.failureCount && attempt.lastAttemptAt && now - attempt.lastAttemptAt < delay) continue;
        // shortcut: the SHA is awaited for one day past the cutoff at the poll interval; a longer GitHub delay leaves the wait unarmed.
        const pendingSha = attempt?.remoteId ? shaPending.get(attempt.remoteId) : undefined;
        const cutoff = seen?.mergedAt ? Date.parse(seen.mergedAt) + config.postMergeDays * 86_400_000 : NaN;
        const outstanding = pendingSha?.marker === "!" || (pendingSha !== undefined && config.postMergeWorkflows.length > 0 && Date.parse(pendingSha.seenAt) <= cutoff);
        const awaitingSha = seen?.state === "merged" && !attempt?.mergeSha && outstanding && now <= cutoff + 86_400_000;
        const identity = prIdentity(link);
        const discoveredPr = listed.get(identity);
        const discoveredChange = Boolean(seen && discoveredPr && (
          (seen.state === "closed" && discoveredPr.state === "open") ||
          (seen.state === "closed" || seen.state === "merged") && Date.parse(discoveredPr.updatedAt) > Date.parse(seen.updatedAt)
        ));
        const ttl = seen
          ? observationTtl(seen, config, now, waitingDeployment?.(identity, attempt?.remoteId)) ?? (awaitingSha ? poll : null)
          : null;
        const recheckDiscovered = discoveredChange && ttl !== null;
        // Only settled merges spread; old closed PRs keep their plain hourly due time.
        const advance = seen?.state === "merged" && ttl !== null && ttl > poll ? settledSpreadMs(prIdentity(link)) : 0;
        if (!force && seen && !recheckDiscovered && !observationDue(seen.observedAt, ttl === null ? null : ttl - advance, config, now)) {
          if (ttl !== null && ttl > 3_600_000 && observationDue(seen.observedAt, 3_600_000 - advance, config, now)) backstop++;
          continue;
        }
        const cutoffIn = seen?.state === "merged" && seen.mergedAt ? Date.parse(seen.mergedAt) + config.postMergeDays * 86_400_000 - now : null;
        const lead = recheckDiscovered || !seen || seen.state === "open" || seen.state === "draft" || (cutoffIn !== null && cutoffIn >= 0 && cutoffIn <= poll);
        const lastAttemptAt = attempt?.lastAttemptAt ?? 0;
        if (force) {
          if (cohort && !cohort.remaining.has(prIdentity(link))) continue;
          // Everything is due, so a scheduled due time means nothing: order by last attempt, and count waiting from the
          // first forced pass that left the PR unread, so old history neither jumps open work at once nor starves.
          // Seeded here, not at the budget stop, so a pass cut by the hard deadline still starts the clock.
          const key = `${projectId} ${prIdentity(link)}`;
          if (!forcedWaiting.has(key)) forcedWaiting.set(key, now);
          const waitingSince = forcedWaiting.get(key)!;
          const overdue = now - waitingSince >= LEAD_MS;
          due.push({ link, tier: overdue ? 0 : lead ? 1 : 2, order: overdue ? waitingSince : lastAttemptAt, seen });
          continue;
        }
        // Open and draft PRs always go ahead of merged and closed ones; within each class, a PR due for LEAD_MS goes first, oldest first.
        const dueAt = ttl !== null && ttl > poll ? Date.parse(seen!.observedAt) + ttl - poll - advance : lastAttemptAt;
        // The class is the last known state, so a failed refresh of a merged PR does not move it into the open class.
        const overdue = now - dueAt >= LEAD_MS, active = !attempt?.state || attempt.state === "open" || attempt.state === "draft";
        due.push({ link, tier: active ? (overdue ? 0 : 1) : overdue ? 2 : lead ? 3 : 4, order: dueAt, seen });
      }
      due.sort((left, right) => left.tier - right.tier || left.order - right.order);
      type Read = { link: PrLink; seen: Seen | null; tier: number; previous: ReturnType<typeof data.snapshot>; lastAttemptAt: number | null; settled: boolean; release: () => void; outcome: Promise<{ snapshot: PrSnapshot } | { error: unknown }> };
      // Reads start up to SNAPSHOT_READS entries ahead of the one being committed; null is a requested PR that is no longer eligible.
      const reads = new Map<number, Read | null>(), finished = new Set<number>();
      const delayedExpedited = new Set<string>();
      let started = 0;
      // At the hard deadline a read still waiting for GitHub keeps its attempt, as a timed-out read always has, so a hung PR does not lead
      // the next pass; a read that already has its result, or never got one, goes back uncharged.
      releaseReads = (abandoned) => {
        if (released) return;
        released = true;
        for (const [index, read] of reads) {
          if (!read) continue;
          if (!finished.has(index) && !(abandoned && !read.settled)) data.restoreAttempt(projectId, read.link, read.lastAttemptAt);
          read.release();
        }
      };
      const startReads = (from: number) => {
        while (started < due.length && started - from < snapshotReads && current() && Date.now() - startedAt < SYNC_BUDGET_MS) {
          const { link, seen, tier } = due[started]!;
          // The request was taken before the pass: read it only while it is still an eligible link of this configuration.
          if (tier === -1 && !data.linksForProject(projectId).some((item) => prIdentity(item) === prIdentity(link) && !item.excluded && config.repositories.includes(item.repository))) { reads.set(started++, null); continue; }
          const identity = prIdentity(link);
          const previous = data.snapshot(projectId, link);
          if (!force && previous.snapshot && previous.snapshot.observedAt !== seen?.observedAt && !previous.error) {
            reads.set(started++, null);
            continue;
          }
          // Let unrelated work use free slots. An expedited link goes to the tail once
          // so its read is still tried if the ongoing card refresh never obtains an observation.
          if (activeReads.get(projectId)?.has(identity) || waitingTargets.has(targetKey(projectId, identity))) {
            if (tier !== -1) {
              reads.set(started++, null);
              continue;
            }
            if (delayedExpedited.has(identity)) break;
            delayedExpedited.add(identity);
            due.push(due.splice(started, 1)[0]!);
            continue;
          }
          const release = claimRead(projectId, identity);
          if (!release) break;
          const lastAttemptAt = attempts.get(identity)?.lastAttemptAt ?? null;
          data.markAttempt(projectId, link);
          forcedWaiting.delete(`${projectId} ${prIdentity(link)}`);
          // An explicitly requested read is foreground from its first request to the last enrichment.
          const reader = tier === -1 ? urgent : client;
          const entry = { link, seen, tier, previous, lastAttemptAt, settled: false, release } as Read;
          entry.outcome = Promise.resolve().then(() => reader.snapshot(link.repository, link.number, config, previous.snapshot))
            .then((snapshot) => ({ snapshot }), (error: unknown) => ({ error }))
            .finally(() => { entry.settled = true; });
          reads.set(started++, entry);
        }
      };
      // A PR whose read ended, in any way but a quota pause, leaves the forced cohort.
      const leaveCohort = (link: PrLink) => {
        if (!cohort) return;
        cohort.remaining.delete(prIdentity(link));
        deferred = cohort.remaining.size;
      };
      for (let index = 0; index < due.length; index++) {
        if (!current()) break;
        startReads(index);
        while (!reads.has(index) && current() && Date.now() - startedAt < SYNC_BUDGET_MS) {
          const active = activeReads.get(projectId);
          if (!active?.size) break;
          await Promise.race(active.values());
          startReads(index);
        }
        if (!reads.has(index)) {
          if (!cohort) deferred = due.length - index;
          break;
        }
        const read = reads.get(index);
        if (!read) continue;
        const { link, seen, tier, previous } = read;
        const reader = tier === -1 ? urgent : client;
        try {
          const outcome = await read.outcome;
          if ("error" in outcome) throw outcome.error;
          const snapshot = outcome.snapshot;
          if (!current()) break;
          const removal = await queueRemoval(projectId, config, snapshot, reader, current);
          if (!current()) break;
          saveObservation(projectId, config, link, snapshot, previous.snapshot, removal, (saved) => {
            config = saved;
            fingerprint = JSON.stringify(saved);
            if (cohort) cohort.fingerprint = fingerprint;
            data.attempted(projectId);
          });
          if (current())
            for (const id of moveCardsToReview(db, store, projectId, snapshot, linksByPr.get(prIdentity(link)) ?? [])) publishTasksChanged(bb, id, projectId);
          const { observedAt: _previousObservedAt, ...oldVisible } = previous.snapshot ?? { observedAt: undefined };
          const { observedAt: _observedAt, ...visible } = snapshot;
          // A stale-to-current refresh is visible even when the facts are identical. Freshness is judged at commit time,
          // and a terminal observation older than one poll renews merged-delivery advisory evidence, which is also visible.
          const committedAt = Date.now(), previousTtl = seen ? observationTtl(seen, config, committedAt) : null;
          // Evidence expires at exactly its TTL (advisories need validUntil > now), so renewal uses >=.
          const renewed = !seen || committedAt - Date.parse(seen.observedAt) >= (previousTtl ?? poll);
          if (previous.error || renewed || JSON.stringify(oldVisible) !== JSON.stringify(visible)) refreshed.add(prIdentity(link));
          if (snapshot.headSha !== previous.snapshot?.headSha || snapshot.baseSha !== previous.snapshot?.baseSha) filesChanged = true;
          checked++;
          finished.add(index);
          leaveCohort(link);
        } catch (error) {
          if (!current()) break;
          if (error instanceof GithubDeferred) {
            // Not tried, so neither a failure nor an attempt: the PR keeps its place in the due order.
            data.restoreAttempt(projectId, link, read.lastAttemptAt);
            finished.add(index);
            paused ??= error;
            if (!cohort) deferred = due.length - index;
            break;
          }
          finished.add(index);
          leaveCohort(link);
          const message = report(link.repository, error);
          // Counted per PR before messages are deduplicated; a permission refusal is not a sync failure.
          if (error instanceof GithubError && [401, 403, 404].includes(error.status)) tolerated++;
          else failures++;
          if (previous.error !== message) refreshed.add(prIdentity(link));
          // Logged once per failure streak: the stored text is generic for anything but a GitHub error, so the cause is named here.
          if (!(error instanceof GithubError) && !previous.error) bb.log.warn(`PR read of ${link.repository}#${link.number} failed: ${errorMessage(error)}${error instanceof Error && error.cause ? `: ${errorMessage(error.cause)}` : ""}`);
          data.fail(projectId, link, message);
          errors.push(message);
        } finally {
          if (finished.has(index)) read.release();
        }
      }
      // Reads started ahead of a stop were never committed: they keep their place, uncharged.
      releaseReads(false);
      // Only this pass's own cohort: after an abandonment the next pass may have replaced it.
      if (cohort && !cohort.remaining.size && forcedCohorts.get(projectId) === cohort) forcedCohorts.delete(projectId);
      // Reads still in flight belong to a stopped pass: their results are dropped, so they stop spending the quota.
      if ([...reads].some(([index, read]) => read && !finished.has(index))) run.abort();
      flush();
      void events.drain();
      if (paused && Date.now() - pausedLogAt >= 10 * 60_000) {
        pausedLogAt = Date.now();
        bb.log.info(`Git sync paused its GitHub requests (${paused.reason}) until ${new Date(paused.until).toISOString().slice(11, 16)} UTC`);
      }
      return finish();
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<SyncResult>((resolve) => {
      timer = setTimeout(() => {
        run.abort();
        releaseReads(true);
        if (!deadlineWarnings.has(projectId) || Date.now() - deadlineWarnings.get(projectId)! >= 3_600_000) {
          deadlineWarnings.set(projectId, Date.now());
          bb.log.warn(`Git sync for project ${projectId} exceeded ${SYNC_DEADLINE_MS / 60_000} min during ${phase}; abandoned`);
        }
        // The cut operation may never resume, so its committed snapshots are published from here, once.
        flush();
        resolve({ checked, errors: [`Git synchronization timed out during ${phase}; retry later`], deferred, failures, tolerated, timedOut: true });
      }, SYNC_DEADLINE_MS);
    });
    const guarded = Promise.race([operation, deadline]).finally(() => clearTimeout(timer));
    pending.set(projectId, guarded);
    try {
      const result = await guarded;
      const elapsed = Date.now() - startedAt;
      // Times and counts only. A quiet scheduled pass says nothing.
      if (result.report && (force || result.checked || result.deferred || result.report.backstop || elapsed >= 30_000)) {
        const { phases, listingRequests: listing, requests, authenticated304s, eligible: scope, pruned: skipped, backstop } = result.report;
        bb.log.info(`Git sync for project ${projectId} (${force ? "manual" : "scheduled"}): ${result.checked} PRs read of ${scope} eligible, ${skipped} outside the window, ${result.deferred} left, ${result.failures} failed, in ${(elapsed / 1000).toFixed(1)} s; phases ${Object.entries(phases).map(([name, ms]) => `${name} ${(ms / 1000).toFixed(1)} s`).join(", ")}; GitHub requests ${listing} listing of ${requests ?? "unknown"} total, ${authenticated304s ?? "unknown"} authenticated conditional 304s; ${backstop} held for the longer backstop`);
      }
      return result;
    } finally {
      pending.delete(projectId);
      followUp(projectId);
    }
  }
  type RefreshResult = z.output<typeof tasksRpcContract.refreshCardPrs.output>;
  const skipReasonOf = (config: Config, link: PrLink, awaited?: string) => link.excluded && prIdentity(link) !== awaited ? "Link is excluded" :
    !config.repositories.includes(link.repository) ? "Repository is not configured" : null;
  const cardRefreshes = new Map<string, Promise<RefreshResult>>();
  function refreshCardPrs(taskId: string): Promise<RefreshResult> {
    const existing = cardRefreshes.get(taskId);
    if (existing) return existing;
    const { projectId } = requireTask(taskId);
    let config = data.config(projectId);
    if (!config.enabled) throw new Error("Git/PR sync is disabled for this project");
    const links = [...new Map(data.links(taskId).map((link) => [prIdentity(link), link])).values()];
    const skipped = (link: PrLink) => skipReasonOf(config, link);
    if (links.every(skipped))
      return Promise.resolve({ links: links.map((link) => ({ url: link.url, status: "skipped", reason: skipped(link)! })) });
    db.transaction(() => {
      const now = Date.now();
      const last = db.prepare<[string], { started_at: number }>("SELECT started_at FROM git_card_refreshes WHERE task_id=?").get(taskId);
      const next = last && last.started_at + 60_000;
      if (next && now < next) throw new Error(`Next card refresh allowed at ${new Date(next).toISOString()}`);
      db.prepare<[string, number]>("INSERT INTO git_card_refreshes VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET started_at=excluded.started_at").run(taskId, now);
    })();

    const result = readLinks(taskId, projectId, config, links, 45_000).finally(() => cardRefreshes.delete(taskId));
    cardRefreshes.set(taskId, result);
    return result;
  }

  /** Reads these PRs now and stores what they answer. Past `deadlineMs` nothing is saved and no card is moved. */
  function readLinks(taskId: string, projectId: string, initial: Config, links: readonly PrLink[], deadlineMs: number, awaited?: string): Promise<RefreshResult> {
    let config = initial;
    const skipped = (link: PrLink) => skipReasonOf(config, link, awaited);
    const run = new AbortController();
    const timer = setTimeout(() => run.abort(), deadlineMs);
    const signal = AbortSignal.any([controller.signal, run.signal]);
    const reader = clientOverride ?? github.withSignal(signal, "foreground");
    const current = () => !signal.aborted && store.tasks.getTask(taskId)?.projectId === projectId &&
      JSON.stringify(data.config(projectId)) === JSON.stringify(config);
    let stop!: () => void;
    const aborted = new Promise<undefined>((resolve) => { stop = () => resolve(undefined); });
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    let pause: string | undefined;
    const ordered: RefreshResult["links"] = [];
    let cursor = 0;
    const refresh = async (link: PrLink): Promise<RefreshResult["links"][number]> => {
      const { url } = link;
      const identity = prIdentity(link);
      const eligible = () => config.repositories.includes(link.repository) &&
        (identity === awaited || data.links(taskId).some((item) => prIdentity(item) === identity && !item.excluded));
      const skipReason = skipped(link);
      if (skipReason) return { url, status: "skipped", reason: skipReason };
      const key = targetKey(projectId, identity);
      waitingTargets.set(key, (waitingTargets.get(key) ?? 0) + 1);
      let release: (() => void) | null = null;
      try {
        while (!pause && current() && !(release = claimRead(projectId, identity))) {
          const active = activeReads.get(projectId)!;
          await Promise.race([aborted, active.get(identity) ?? Promise.race(active.values())]);
        }
      } finally {
        const waiting = waitingTargets.get(key)! - 1;
        if (waiting) waitingTargets.set(key, waiting);
        else waitingTargets.delete(key);
      }
      const deferred = (reason: string) => ({ url, status: "deferred" as const, reason });
      try {
        if (pause) return deferred(pause);
        if (!release || !current()) return deferred("Refresh timed out or the card or Git settings changed");
        if (!eligible()) return { url, status: "skipped", reason: "Link is no longer eligible" };
        const previous = data.snapshot(projectId, link).snapshot;
        const snapshot = await Promise.race([aborted, reader.snapshot(link.repository, link.number, config, previous)]);
        if (!snapshot || !current()) return deferred("Refresh timed out or the card or Git settings changed");
        const removal = await Promise.race([aborted, queueRemoval(projectId, config, snapshot, reader, current)]);
        if (!current()) return deferred("Refresh timed out or the card or Git settings changed");
        if (!eligible()) return { url, status: "skipped", reason: "Link is no longer eligible" };
        saveObservation(projectId, config, link, snapshot, previous, removal, (saved) => { config = saved; });
        const linked = data.linksForProject(projectId);
        const affected = linked.filter((item) => prIdentity(item) === prIdentity(snapshot) && !item.excluded);
        for (const id of moveCardsToReview(db, store, projectId, snapshot, affected)) publishTasksChanged(bb, id, projectId);
        if (snapshot.headSha !== previous?.headSha || snapshot.baseSha !== previous?.baseSha) publishPrs(projectId, linked.map((item) => item.taskId));
        else publishPrs(projectId, affected.map((item) => item.taskId));
        return { url, status: "refreshed", state: snapshot.state, observedAt: snapshot.observedAt };
      } catch (error) {
        if (error instanceof GithubDeferred) {
          pause ??= `GitHub deferred requests until ${new Date(error.until).toISOString()} (${error.reason})`;
          return deferred(pause);
        }
        if (error instanceof GithubError && error.status === 429) {
          pause ??= error.message;
          return deferred(pause);
        }
        if (!current()) return deferred("Refresh timed out or the card or Git settings changed");
        return { url, status: "failed", reason: error instanceof GithubError ? error.message : "GitHub synchronization unavailable; retry later" };
      } finally {
        release?.();
      }
    };
    const worker = async () => {
      while (cursor < links.length) {
        const index = cursor++;
        ordered[index] = await refresh(links[index]!);
      }
    };
    return Promise.all(Array.from({ length: Math.min(links.length, snapshotReads) }, worker))
      .then(() => ({ links: ordered }))
      .finally(() => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
      });
  }

  /**
   * The PR state a pause is judged by, read before it is written: the card's delivering PRs not yet stored as merged or closed, and the PR the pause is to wait for. It skips the refresh
   * cooldown and joins no running refresh. It never fails the pause: what is not read in time, or fails, stays as stored.
   */
  async function readForPause(taskId: string, awaitedUrl?: string): Promise<void> {
    const { projectId } = requireTask(taskId);
    const config = data.config(projectId);
    if (!config.enabled) return;
    const open = new Map<string, PrLink>();
    const unresolved = (link: Pick<PrLink, "repository" | "number">) => !["merged", "closed"].includes(data.snapshot(projectId, link).snapshot?.state ?? "");
    for (const link of data.links(taskId))
      if (link.confirmed && !link.excluded && link.role === "delivers" && config.repositories.includes(link.repository) && unresolved(link)) open.set(prIdentity(link), link);
    let awaited: string | undefined;
    if (awaitedUrl) {
      const address = parsePrUrl(awaitedUrl);
      if (config.repositories.includes(address.repository) && unresolved(address)) {
        awaited = prIdentity(address);
        open.set(awaited, unlinked(taskId, address.repository, address.number));
      }
    }
    if (!open.size) return;
    try {
      await readLinks(taskId, projectId, config, [...open.values()], PAUSE_READ_MS, awaited);
    } catch (error) {
      bb.log.warn(`PR state could not be read before a pause: ${errorMessage(error)}`);
    }
  }

  async function manualSync(projectId: string, callerKind: string, threadId: string | null = null) {
    requireProject(projectId);
    if (!data.config(projectId).enabled) throw new Error("Git/PR sync is disabled for this project");
    db.transaction(() => {
      const now = Date.now();
      const last = db.prepare<[string], { started_at: number }>(
        "SELECT started_at FROM git_manual_syncs WHERE project_id=? ORDER BY started_at DESC LIMIT 1",
      ).get(projectId);
      const next = last && last.started_at + 10 * 60_000;
      if (next && now < next) throw new Error(`Next project sync allowed at ${new Date(next).toISOString()}`);
      if (pending.has(projectId)) throw new Error("A project sync is already running; retry after it finishes");
      db.prepare<[string, number, string, string | null]>(
        "INSERT INTO git_manual_syncs(project_id, started_at, caller_kind, thread_id) VALUES (?, ?, ?, ?)",
      ).run(projectId, now, callerKind, threadId);
    })();
    const { checked, errors, deferred } = await syncProject(projectId, true);
    return { checked, errors: deferred ? [...errors, `${deferred} PRs deferred to the next pass`] : errors };
  }

  const registerManagerTool = () => bb.agents.registerTool({
    name: "work_board_sync_project",
    description: "Force Git/PR synchronization for a Work Board tracker as its configured manager. Set mode to audit to read the last 50 manual starts without syncing. For a single card use bb work-board pr refresh KEY.",
    parameters: z.strictObject({
      project: z.string().trim().min(1),
      mode: z.enum(["sync", "audit"]).optional(),
    }),
    async execute({ project, mode }, ctx) {
      try {
        const tracker = store.tasks.listProjects().find((candidate) => candidate.prefix.toUpperCase() === project.toUpperCase());
        if (!tracker) throw new Error("Work Board tracker not found");
        const caller = ctx?.threadId;
        if (!caller?.startsWith("thr_") || managerOf(db, tracker.id) !== caller)
          throw new Error("Only the configured manager session can sync a project or read its sync audit. Use bb work-board pr refresh KEY for a card.");
        if (mode === "audit") {
          const rows = db.prepare<[string], { startedAt: number; callerKind: string; threadId: string | null }>(
            `SELECT started_at AS startedAt, caller_kind AS callerKind, thread_id AS threadId
             FROM git_manual_syncs WHERE project_id=? ORDER BY started_at DESC LIMIT 50`,
          ).all(tracker.id);
          return JSON.stringify({
            project: tracker.prefix,
            entries: rows.map((row) => ({ ...row, startedAt: new Date(row.startedAt).toISOString() })),
          });
        }
        return JSON.stringify(await manualSync(tracker.id, "manager_tool", caller));
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: errorMessage(error) }] };
      }
    },
  });
  const handlers: Pick<
    PluginRpcHandlers<typeof tasksRpcContract>,
    | "prSummaries"
    | "getGitSyncConfig"
    | "setGitSyncConfig"
    | "listPrLinks"
    | "linkPr"
    | "unlinkPr"
    | "listPrEvents"
    | "syncGit"
    | "refreshCardPrs"
    | "getCommitWatch"
    | "watchCommit"
    | "clearCommitWatch"
  > = {
    prSummaries({ taskIds }) {
      const summaries = data.summaries(taskIds);
      const overlaps = data.overlapsForTasks(summaries.map((summary) => summary.taskId));
      return { summaries: summaries.map((summary) => ({ ...summary, overlaps: overlaps.get(summary.taskId) ?? [] })) };
    },
    async getGitSyncConfig({ projectId }) {
      const project = requireProject(projectId);
      const fromRemote = (remote: string | null) => {
        const match = remote?.match(
          /^(?:https?:\/\/(?:[^/@]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/i,
        );
        const parsed = repositorySchema.safeParse(match?.[1]);
        return parsed.success ? parsed.data : null;
      };
      let suggestedRepository: string | null = null;
      const available = new Set<string>();
      const linkedId = project.linkedBbProjectId;
      // A linked project offers only its own repository, so other projects' repositories stay out of its settings.
      if (linkedId) {
        try {
          const linked = await bb.sdk.projects.get({ projectId: linkedId });
          suggestedRepository = fromRemote(linked.gitRemoteUrl);
          if (suggestedRepository) available.add(suggestedRepository);
        } catch {
          /* Manual configuration stays available if the BB project cannot be read. */
        }
      } else {
        try {
          for (const entry of await bb.sdk.projects.list({ includePersonal: true })) {
            const repository = fromRemote(entry.gitRemoteUrl);
            if (repository) available.add(repository);
          }
        } catch {
          /* Manual configuration stays available if BB projects cannot be read. */
        }
      }
      return {
        config: data.config(projectId),
        suggestedRepository,
        linkedBbProject: Boolean(linkedId),
        availableRepositories: [...available].sort(),
      };
    },
    setGitSyncConfig({ projectId, config, baseConfig }) {
      requireProject(projectId);
      const canonical = (value: unknown) => JSON.stringify(gitSyncConfigSchema.parse(value));
      const saved = db.transaction(() => {
        if (baseConfig && canonical(data.config(projectId)) !== canonical(baseConfig)) throw new Error(STALE_GIT_CONFIG);
        return data.setConfig(projectId, gitSyncConfigSchema.parse(config));
      })();
      discovery.clear();
      publishProjectsChanged(bb, projectId);
      publishProjectPrs(projectId);
      return { config: saved };
    },
    listPrLinks({ taskId }) {
      const task = requireTask(taskId);
      const config = data.config(task.projectId);
      return {
        overlaps: data.overlaps(taskId),
        links: data.links(taskId).map((link) => {
          const cached = data.snapshot(task.projectId, link);
          return {
            link,
            ...cached,
            stale:
              link.excluded ||
              !config.repositories.includes(link.repository) ||
              Boolean(cached.error) ||
              !cached.snapshot ||
              observationStale(cached.snapshot.observedAt, observationTtl(cached.snapshot, config, Date.now()), Date.now()),
          };
        }),
      };
    },
    async linkPr({ taskId, url, role, part, ownerThreadId }) {
      const db = bb.storage.database(), trigger = `pr:${prIdentity(parsePrUrl(url))}`;
      const known = hasPlanDebtEvent(db, taskId, trigger);
      const link = remember(taskId, url, "manual", { role, part, ownerThreadId });
      if (ownerThreadId && events.wake(link)) void events.drain();
      // A PR whose read failed or never happened is read next at priority, instead of waiting out its backoff.
      const cached = data.snapshot(requireTask(taskId).projectId, link);
      if (cached.error || !cached.snapshot) {
        const projectId = requireTask(taskId).projectId;
        requested.set(projectId, (requested.get(projectId) ?? new Set<string>()).add(prIdentity(link)));
        followUp(projectId);
      }
      if (known || !hasPlanDebtEvent(db, taskId, trigger)) return { link };
      await planDebtService(bb, store.tasks).drain();
      return { link, note: "Plan debt: this card works without an approved plan; a reminder for its executors was recorded." };
    },
    unlinkPr({ taskId, url }) {
      const task = requireTask(taskId);
      const address = parsePrUrl(url);
      const old = data
        .links(taskId)
        .find((link) => prIdentity(link) === prIdentity(address));
      const now = new Date().toISOString();
      data.saveLink(
        prLinkSchema.parse({
          ...address,
          url: `https://github.com/${address.repository}/pull/${address.number}`,
          taskId,
          source: "manual",
          role: "related",
          part: null,
          confirmed: false,
          remoteId: null,
          createdAt: now,
          ...old,
          excluded: true,
          updatedAt: now,
        }),
      );
      publishProjectPrs(task.projectId);
      return { excluded: true };
    },
    listPrEvents({ taskId, limit }) {
      requireTask(taskId);
      return { events: events.list(taskId, limit) };
    },
    refreshCardPrs: ({ taskId }) => refreshCardPrs(taskId),
    getCommitWatch: ({ taskId }) => ({ watch: commits.get(taskId) }),
    watchCommit: ({ taskId, sha, repository }) => ({ watch: commits.watch(taskId, sha, repository) }),
    clearCommitWatch: ({ taskId }) => ({ cleared: commits.clear(taskId) }),
    syncGit({ projectId }, ctx?: ExperimentalPluginRpcHandlerContext) {
      return manualSync(projectId, ctx?.experimental_caller?.kind ?? "unknown");
    },
  };
  const sweeping = new Map<string, Promise<void>>();
  let prunedAt = 0;
  /** One post-merge wait sweep per project at a time; the projects not already sweeping share one SWEEP_BUDGET_MS budget. */
  const sweep = (projectIds: string[]) => {
    const claimed = projectIds.filter((projectId) => !sweeping.has(projectId));
    if (claimed.length) {
      const budget = new AbortController();
      const timer = setTimeout(() => budget.abort(), SWEEP_BUDGET_MS);
      const running: Promise<void> = events.sweep(claimed, clientOverride ?? github.withSignal(budget.signal), budget.signal, Date.now() + SWEEP_BUDGET_MS)
        .then(({ advanced, remaining, paused }) => {
          // A quota deferral is told apart from the sweep's own time budget, so a log reader sees which one held the waits back.
          const why = paused ? `paused its GitHub requests (${paused.reason}) until ${new Date(paused.until).toISOString().slice(11, 16)} UTC` : "stopped at its budget";
          if (advanced || remaining) bb.log.info(`PR event sweep advanced ${advanced} deployment waits${remaining ? ` and ${why} with ${remaining} left for the next run` : ""}`);
        })
        .catch((error: unknown) => bb.log.warn(`PR event sweep for ${claimed.join(", ")} failed: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => {
          clearTimeout(timer);
          for (const projectId of claimed) if (sweeping.get(projectId) === running) sweeping.delete(projectId);
        });
      for (const projectId of claimed) sweeping.set(projectId, running);
    }
    return Promise.all(new Set(projectIds.map((projectId) => sweeping.get(projectId)))).then(() => {});
  };
  /** One pass over the watched commits, on its own time budget; it does not depend on the PR message switch. */
  const watchCommits = async () => {
    const budget = new AbortController();
    const timer = setTimeout(() => budget.abort(), SWEEP_BUDGET_MS);
    const signal = AbortSignal.any([controller.signal, budget.signal]);
    try { await commits.run(clientOverride ?? github.withSignal(signal), signal, controller.signal); }
    finally { clearTimeout(timer); }
  };
  const enabledProjects = () => store.tasks.listProjects().map((project) => project.id).filter((projectId) => data.config(projectId).enabled);
  return {
    handlers,
    registerManagerTool,
    remember,
    syncProject,
    readForPause,
    watchCommits,
    sweep,
    events,
    /** Startup: deliver what a restart left behind and settle waits whose deadline passed while the plugin was down. */
    async startEvents() {
      await events.drain();
      await sweep(enabledProjects());
      await events.drain();
    },
    /** Deferral is load management and stays ok; a hard timeout or failed GitHub requests fail the scheduled run. */
    async runDue() {
      const problems: string[] = [];
      // PRs are refreshed first, so a slow post-merge sweep never delays open work.
      for (const projectId of enabledProjects()) {
        // An earlier project's refresh may have taken long enough for this one to be turned off.
        if (!data.config(projectId).enabled || !data.due(projectId)) continue;
        const outcome = await syncProject(projectId);
        if (outcome.deferred) bb.log.info(`Git sync for project ${projectId} checked ${outcome.checked} PRs and deferred ${outcome.deferred} to the next pass`);
        if (outcome.tolerated) bb.log.warn(`Git sync for project ${projectId} tolerated ${outcome.tolerated} optional lookup or permission failures`);
        if (outcome.timedOut) problems.push(`project ${projectId}: ${outcome.errors[0]} (${outcome.checked} PRs checked)`);
        else if (outcome.failures) problems.push(`project ${projectId}: ${outcome.failures} GitHub request failures (${outcome.checked} PRs checked)`);
      }
      // Waits keep their own due times, so forced syncs that push a project's due time back never hold them.
      await sweep(enabledProjects());
      // Pruning scans the links of every recorded PR, so it runs hourly, not on every pass.
      if (Date.now() - prunedAt >= 3_600_000) { prunedAt = Date.now(); events.prune(); }
      await events.drain();
      await watchCommits();
      // The hourly request counters that tell how much of the shared quota this plugin spends; counts only, no credentials or URLs.
      if (Date.now() - quotaLoggedAt >= 3_600_000) {
        const stats = github.quota.take(), minutes = Math.round((Date.now() - quotaLoggedAt) / 60_000);
        quotaLoggedAt = Date.now();
        if (stats.requests.background + stats.requests.foreground + stats.deferred > 0)
          bb.log.info(`GitHub requests in the last ${minutes} min: ${stats.requests.background} background, ${stats.requests.foreground} foreground, ${stats.debits} debited, ${stats.deferred} background requests deferred${stats.lowWater === null ? "" : `, lowest remaining quota ${stats.lowWater}`}`);
      }
      if (problems.length) throw new Error(`Git sync incomplete: ${problems.join("; ")}`);
    },
  };
}
