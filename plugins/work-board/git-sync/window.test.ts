import { afterEach, describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "../api";
import { createGithubClient, GithubDeferred, GithubError, type Discovery } from "./github";
import { gitSyncService } from "./service";
import { createGitSyncStore } from "./store";
import { gitSyncConfigSchema, prIdentity, prLinkSchema, prSnapshotSchema } from "../shared/git-sync";

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(hosts.splice(0).map((host) => host.harness.dispose()));
});
const sha = "a".repeat(40);
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-03T12:00:00.000Z");
const rawPull = (number: number, updatedAt: number, title = `Work ${number}`) => ({
  number, node_id: `PR_${number}`, html_url: `https://github.com/example/service/pull/${number}`, title, state: "open" as const,
  updated_at: new Date(updatedAt).toISOString(), merged_at: null, merge_commit_sha: null, head: { sha },
  base: { ref: "trunk", sha, repo: { full_name: "example/service", id: 1 } },
});
type Raw = ReturnType<typeof rawPull>;

/** A GitHub that serves the open list and the updated list page by page, and counts what it was asked. */
function listings(open: Raw[], updated: Raw[] | ((page: number) => Raw[]), failFrom = Infinity) {
  const requests: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    requests.push(url.search);
    if (requests.length >= failFrom) return new Response("broken", { status: 500 });
    const page = Number(url.searchParams.get("page"));
    const rows = url.searchParams.get("state") === "open" ? open.slice((page - 1) * 100, page * 100) : typeof updated === "function" ? updated(page) : updated.slice((page - 1) * 100, page * 100);
    return new Response(JSON.stringify(rows));
  });
  return { fetcher, requests, client: createGithubClient({ token: async () => "token", signal: new AbortController().signal, fetcher }) };
}

describe("discovery window", () => {
  it("reads every open PR and every PR updated in the window past 2000 rows, with the listing request count", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const recent = Array.from({ length: 2150 }, (_, index) => rawPull(index + 1, NOW - 1000 * (index + 1)));
    const old = Array.from({ length: 300 }, (_, index) => rawPull(5000 + index, NOW - 60 * DAY - index));
    const oldOpen = rawPull(9000, NOW - 90 * DAY);
    const { client, requests } = listings([oldOpen], [...recent, ...old]);
    const found: Discovery = await client.discover("example/service", 30);
    expect(found).toHaveLength(2151);
    expect(found.map((pr) => pr.number)).toContain(9000);
    expect(found.some((pr) => pr.number >= 5000 && pr.number < 9000)).toBe(false);
    expect(found).toMatchObject({ complete: true, requests: 23 });
    expect(requests).toHaveLength(23);
  });

  it("keeps rows exactly at the cutoff, including ties that continue onto the next page", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const cutoff = NOW - 30 * DAY;
    const rows = [...Array.from({ length: 100 }, (_, index) => rawPull(index + 1, cutoff)), rawPull(101, cutoff), rawPull(102, cutoff - 1)];
    const { client, requests } = listings([], rows);
    const found = await client.discover("example/service", 30);
    expect(found.map((pr) => pr.number).sort((x, y) => x - y)).toEqual(Array.from({ length: 101 }, (_, index) => index + 1));
    expect(requests).toHaveLength(3);
    expect(found.complete).toBe(true);
  });

  it("lists a PR once when it is both open and recently updated", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const { client } = listings([rawPull(7, NOW - DAY, "Open copy")], [rawPull(7, NOW - DAY, "Updated copy"), rawPull(8, NOW - 2 * DAY)]);
    const found = await client.discover("example/service", 30);
    expect(found.map((pr) => pr.number).sort()).toEqual([7, 8]);
    expect(found.find((pr) => pr.number === 7)?.title).toBe("Updated copy");
  });

  it("stops at the page bound with what it found and says the scan is incomplete", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const { client, requests } = listings([], (page) => Array.from({ length: 100 }, (_, index) => rawPull(page * 1000 + index, NOW - 1000)));
    const found = await client.discover("example/service", 30);
    expect(found).toHaveLength(10_000);
    expect(found).toMatchObject({ complete: false, requests: 101 });
    expect(requests).toHaveLength(101);
  });

  it("keeps what it read when a later page fails, reports it as incomplete, and throws when nothing was read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const rows = Array.from({ length: 450 }, (_, index) => rawPull(index + 1, NOW - 1000 * (index + 1)));
    const partial = listings([], rows, 4);
    const found = await partial.client.discover("example/service", 30);
    expect(found).toHaveLength(200);
    expect(found.complete).toBe(false);
    expect(found.error).toMatchObject({ status: 500 });
    await expect(listings([], rows, 1).client.discover("example/service", 30)).rejects.toThrow("HTTP 500");
  });
});

const snap = (repository: string, number: number) => prSnapshotSchema.parse({
  repository, number, remoteId: `PR_${repository}_${number}`, url: `https://github.com/${repository}/pull/${number}`, title: "Work", state: "open",
  headSha: sha, mergeSha: null, mergedAt: null, baseBranch: "trunk", updatedAt: new Date().toISOString(), observedAt: new Date().toISOString(),
  checks: [], requirementsKnown: false, ci: "no_checks", mergeState: "CLEAN", mergeable: true, review: null, unresolvedThreads: null, coverage: [],
});
function setup(snapshotReads = 4) {
  const host = createFakePluginHost({ pluginId: "work-board" });
  hosts.push(host);
  const store = createStore(host.bb);
  const discover = vi.fn(async (): Promise<Discovery> => Object.assign([], { complete: true }));
  const client = { discover, referenceText: vi.fn(async () => ""), snapshot: vi.fn(async (repository: string, number: number) => snap(repository, number)) };
  const service = gitSyncService(host.bb, store, client, { snapshotReads });
  registerTasksApi(host.bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "ABC", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Work" });
  const other = store.tasks.createTask({ projectId: project.id, title: "Other work" });
  const data = createGitSyncStore(host.bb.storage.database());
  const seed = (number: number, source: "title" | "manual" | "evidence" | "environment" = "title", taskId = task.id) => {
    const now = new Date().toISOString();
    return data.saveLink(prLinkSchema.parse({
      repository: "example/service", number, url: `https://github.com/example/service/pull/${number}`, taskId, source, role: "related", part: null,
      confirmed: source === "manual", excluded: false, remoteId: null, createdAt: now, updatedAt: now,
    }));
  };
  const configure = (value: Record<string, unknown> = {}) => service.handlers.setGitSyncConfig({
    projectId: project.id, config: gitSyncConfigSchema.parse({ repositories: ["example/service"], lookbackDays: 14, ...value }),
  });
  const recent = (numbers: number[]) => numbers.map((number) => rawPull(number, Date.now() - number * 1000, `ABC-1 work ${number}`));
  const read = () => client.snapshot.mock.calls.map(([, number]) => number);
  return { host, store, project, task, other, data, discover, client, service, seed, configure, recent, read };
}

describe("a narrowed lookback", () => {
  it("prunes an old deferred set, keeps the links and snapshots, and drains the rest across forced passes without rereads", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const f = setup(1);
    await f.configure({ lookbackDays: 30 });
    // Links an earlier, wider window found: never read, and outside the window once it narrows.
    for (let number = 2000; number < 3350; number++) f.seed(number);
    await f.configure({ lookbackDays: 14 });
    const recent = Array.from({ length: 40 }, (_, index) => index + 1);
    f.discover.mockImplementation(async () => Object.assign(f.recent(recent), { complete: true }));
    // Each read takes 70 s, so a pass starts three PRs inside its three-minute budget.
    f.client.snapshot.mockImplementation(async (repository: string, number: number) => {
      vi.setSystemTime(Date.now() + 70_000);
      return snap(repository, number);
    });
    const deferred: number[] = [];
    for (let pass = 0; pass < 20; pass++) {
      const result = await f.service.syncProject(f.project.id, true);
      deferred.push(result.deferred);
      if (pass === 0) expect(result.report).toMatchObject({ eligible: 40, pruned: 1350 });
      if (!result.deferred) break;
    }
    expect(deferred).toEqual([37, 34, 31, 28, 25, 22, 19, 16, 13, 10, 7, 4, 1, 0]);
    expect(f.read().sort((x, y) => x - y)).toEqual(recent);
    expect(f.data.linksForProject(f.project.id)).toHaveLength(1390);
    // A new forced invocation after the cohort drained starts a new cohort of every eligible PR.
    f.client.snapshot.mockClear();
    expect((await f.service.syncProject(f.project.id, true)).deferred).toBe(37);
    expect(f.read()).toHaveLength(3);
  });

  it("keeps every PR that was linked another way, or that has another eligible link, even outside the window", async () => {
    const f = setup(1);
    await f.configure();
    for (const number of [101, 102]) f.seed(number);
    f.seed(103, "manual");
    f.seed(104, "evidence");
    f.seed(105, "environment");
    f.seed(106, "title");
    f.seed(106, "manual", f.other.id);
    await f.service.syncProject(f.project.id, true);
    expect(f.read().sort()).toEqual([103, 104, 105, 106]);
    const [snapshot] = [f.data.snapshot(f.project.id, { repository: "example/service", number: 101 })];
    expect(snapshot.snapshot).toBeNull();
    expect(f.data.linksForProject(f.project.id)).toHaveLength(7);
  });

  it("keeps following a title-linked PR that is open or merged inside the post-merge window, though the lookback excludes it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const f = setup(1);
    await f.configure({ lookbackDays: 1, postMergeDays: 7 });
    const keep = (number: number, state: "open" | "merged", mergedDaysAgo?: number) => {
      const link = f.seed(number);
      f.data.saveSnapshot(f.project.id, link, {
        ...snap("example/service", number), state,
        ...(state === "merged" ? { mergedAt: new Date(NOW - mergedDaysAgo! * DAY).toISOString(), mergeSha: sha } : {}),
        observedAt: new Date(NOW - 10 * DAY).toISOString(),
      });
    };
    keep(301, "open");
    keep(302, "merged", 3);
    keep(303, "merged", 30);
    const result = await f.service.syncProject(f.project.id, true);
    expect(f.read().sort()).toEqual([301, 302]);
    expect(result.report).toMatchObject({ eligible: 2, pruned: 1 });
  });

  it("keeps reading a merge whose SHA is still awaited when a shorter window excludes it, and leaves an armed deployment wait to its own sweep", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const f = setup(1);
    await f.configure({ lookbackDays: 1, postMergeDays: 1, enabled: true });
    const db = f.host.bb.storage.database();
    const merge = (number: number) => {
      const link = f.seed(number);
      f.data.saveSnapshot(f.project.id, link, { ...snap("example/service", number), state: "merged", mergedAt: new Date(NOW - 3 * DAY).toISOString(), mergeSha: sha, observedAt: new Date(NOW - 10 * DAY).toISOString() });
    };
    for (const number of [301, 302, 303, 304]) merge(number);
    const remote = (number: number) => `PR_example/service_${number}`;
    // 301 and 302: the merge SHA is not known yet ("?" and "!" are the two awaiting markers).
    for (const [number, marker] of [[301, "?"], [302, "!"]] as const)
      db.prepare("INSERT INTO pr_event_state(project_id, remote_id, initialized_at, merge_sha, merge_seen_at) VALUES (?, ?, ?, ?, ?)")
        .run(f.project.id, remote(number), new Date(NOW - 3 * DAY).toISOString(), marker, new Date(NOW - 3 * DAY).toISOString());
    // 303: a deployment wait armed under a 7-day postMergeDays, still waiting with its saved deadline.
    db.prepare(`INSERT INTO pr_deploy_waits(project_id, remote_id, identity, repository, number, base_branch, merge_sha, merged_at, deadline, workflows, days, state)
      VALUES (?, ?, ?, 'example/service', 303, 'trunk', ?, ?, ?, '["Deploy"]', 7, 'waiting')`)
      .run(f.project.id, remote(303), prIdentity({ repository: "example/service", number: 303 }), sha, new Date(NOW - 3 * DAY).toISOString(), new Date(NOW + 4 * DAY).toISOString());
    const wait = () => db.prepare("SELECT * FROM pr_deploy_waits WHERE project_id=?").all(f.project.id);
    const before = wait();
    const result = await f.service.syncProject(f.project.id, true);
    // 304 has nothing pending; 303 is left to its sweep, which is the only thing that settles it.
    expect(f.read().sort()).toEqual([301, 302]);
    expect(result.report).toMatchObject({ eligible: 2, pruned: 2 });
    expect(wait()).toEqual(before);
    expect(wait()).toMatchObject([{ state: "waiting", days: 7 }]);
  });

  it("lets a PR that became eligible join a resumed forced cohort, and drops a cohort that is an hour old", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const f = setup(1);
    await f.configure({ titleDiscovery: false });
    for (let number = 101; number <= 106; number++) f.seed(number, "manual");
    f.client.snapshot.mockImplementation(async (repository: string, number: number) => {
      vi.setSystemTime(Date.now() + 70_000);
      return snap(repository, number);
    });
    expect((await f.service.syncProject(f.project.id, true)).deferred).toBe(3);
    f.seed(107, "manual");
    expect((await f.service.syncProject(f.project.id, true)).deferred).toBe(1);
    expect((await f.service.syncProject(f.project.id, true)).deferred).toBe(0);
    expect(f.read().sort()).toEqual([101, 102, 103, 104, 105, 106, 107]);
    // An unfinished cohort is dropped once it is an hour old: the next manual Sync starts over.
    expect((await f.service.syncProject(f.project.id, true)).deferred).toBe(4);
    vi.setSystemTime(Date.now() + 61 * 60_000);
    expect((await f.service.syncProject(f.project.id, true)).deferred).toBe(4);
  });

  it("learns nothing from a scan that did not finish: failed, page-bounded and unflagged scans prune nothing", async () => {
    for (const scan of [
      Object.assign([], { complete: false, error: new GithubError(502, "GitHub request failed (HTTP 502)") }),
      Object.assign([], { complete: false }),
      [] as Discovery,
    ]) {
      const f = setup(1);
      await f.configure();
      f.seed(201);
      f.discover.mockResolvedValue(scan);
      const result = await f.service.syncProject(f.project.id, true);
      expect(f.read()).toEqual([201]);
      expect(result.report?.pruned).toBe(0);
      if (scan.complete === false) expect(result.errors).toHaveLength(1);
      else expect(result.errors).toEqual([]);
    }
  });

  it("pauses, not fails, when the scan was cut by the quota guard", async () => {
    const f = setup(1);
    await f.configure();
    f.seed(201);
    f.discover.mockResolvedValue(Object.assign([], { complete: false, error: new GithubDeferred(Date.now() + 60_000, "quota") }));
    const result = await f.service.syncProject(f.project.id, true);
    expect(result).toMatchObject({ errors: [], failures: 0, tolerated: 0 });
    expect(f.read()).toEqual([201]);
  });
});

describe("parallel snapshot reads", () => {
  it("keeps at most four reads in flight, one per PR, and isolates a failed read", async () => {
    const f = setup(4);
    await f.configure({ titleDiscovery: false });
    const numbers = Array.from({ length: 12 }, (_, index) => 101 + index);
    for (const number of numbers) f.seed(number, "manual");
    let flying = 0, peak = 0;
    f.client.snapshot.mockImplementation(async (repository: string, number: number) => {
      flying++;
      peak = Math.max(peak, flying);
      await new Promise((resolve) => setTimeout(resolve, 30 - (number % 5) * 5));
      flying--;
      if (number === 105) throw new GithubError(502, "down");
      return snap(repository, number);
    });
    const result = await f.service.syncProject(f.project.id, true);
    expect(peak).toBe(4);
    expect(f.read().sort()).toEqual(numbers);
    expect(result).toMatchObject({ checked: 11, failures: 1, deferred: 0 });
    expect(result.errors).toHaveLength(1);
  });

  it("lets a pass cut by the hard deadline release its reads at once, and a late unwind cannot touch the next pass's attempts", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(NOW);
    const f = setup(2);
    await f.configure({ titleDiscovery: false });
    for (const number of [101, 102, 103]) f.seed(number, "manual");
    const key = (number: number) => prIdentity({ repository: "example/service", number });
    const attempt = (number: number) => f.data.attempts(f.project.id).get(key(number))?.lastAttemptAt ?? null;
    // Pass 1: PR 101 never answers until the test lets it; PR 102 answers at once but is never committed.
    let lateRead!: () => void;
    f.client.snapshot.mockImplementation(async (repository: string, number: number) => {
      if (number !== 101) return snap(repository, number);
      await new Promise<void>((resolve) => { lateRead = resolve; });
      return snap(repository, number);
    });
    const first = f.service.syncProject(f.project.id, true);
    await vi.waitFor(() => expect(f.client.snapshot).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(await first).toMatchObject({ timedOut: true, checked: 0 });
    // Released before the next pass can start: the hung read keeps its attempt, the finished uncommitted one goes back uncharged.
    const hung = attempt(101);
    expect(hung).not.toBeNull();
    expect(attempt(102)).toBeNull();
    // Pass 2 starts and marks its own attempts while pass 1's operation is still unwinding.
    const gates: (() => void)[] = [];
    f.client.snapshot.mockClear();
    f.client.snapshot.mockImplementation((repository: string, number: number) => new Promise<ReturnType<typeof snap>>((resolve) => { gates.push(() => resolve(snap(repository, number))); }));
    const second = f.service.syncProject(f.project.id, true);
    await vi.waitFor(() => expect(f.client.snapshot).toHaveBeenCalledTimes(2));
    expect(f.read()).toEqual([102, 103]);
    const marked = attempt(102);
    expect(marked).toBeGreaterThan(hung!);
    lateRead();
    await vi.advanceTimersByTimeAsync(10);
    expect(attempt(102)).toBe(marked);
    expect(attempt(103)).toBe(marked);
    expect(attempt(101)).toBe(hung);
    let done = false;
    void second.finally(() => { done = true; });
    while (!done) { gates.splice(0).forEach((open) => open()); await vi.advanceTimersByTimeAsync(10); }
    expect(await second).toMatchObject({ checked: 3, deferred: 0 });
  });

  it("keeps an abandoned pass that resumes from an await nothing can cancel away from the next pass's cohort and attempts", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(NOW);
    const f = setup(1);
    await f.configure({ titleDiscovery: false });
    const numbers = [101, 102, 103, 104, 105, 106];
    for (const number of numbers) f.seed(number, "manual");
    // A worker whose environment PR names a card makes the pass read PR text before its snapshots.
    f.host.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: readonly string[] }) => (threadIds ?? []).map((id) => makeThreadResponse({ id, environmentId: "env_example" })));
    f.host.harness.sdk.stub("plugins.callRpc", async () => ({ env_example: { outcome: "available", pullRequest: { number: 101, title: "Worker PR", state: "open", url: "https://github.com/example/service/pull/101", updatedAt: "2026-12-01T00:00:00.000Z" } } }));
    f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId: "thr_worker", title: "Worker", presetName: "Default", liveStatus: "working" });
    let resume!: (error: Error) => void;
    f.client.referenceText.mockImplementationOnce(() => new Promise<string>((_, reject) => { resume = reject; }));
    f.client.snapshot.mockImplementation(async (repository: string, number: number) => {
      vi.setSystemTime(Date.now() + 70_000);
      return snap(repository, number);
    });
    const first = f.service.syncProject(f.project.id, true);
    await vi.waitFor(() => expect(f.client.referenceText).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(await first).toMatchObject({ timedOut: true, checked: 0 });
    // The next pass runs while the old one is still stuck: it reads three of six and leaves three in its cohort.
    expect(await f.service.syncProject(f.project.id, true)).toMatchObject({ checked: 3, deferred: 3 });
    const marks = new Map(numbers.map((number) => [number, f.data.attempts(f.project.id).get(prIdentity({ repository: "example/service", number }))?.lastAttemptAt ?? null]));
    const calls = f.client.snapshot.mock.calls.length;
    // The old pass wakes up, long after the hard deadline, the way an aborted token lookup would.
    resume(new Error("aborted"));
    await vi.advanceTimersByTimeAsync(10);
    expect(f.client.snapshot.mock.calls.length).toBe(calls);
    for (const number of numbers)
      expect(f.data.attempts(f.project.id).get(prIdentity({ repository: "example/service", number }))?.lastAttemptAt ?? null).toBe(marks.get(number));
    // The cohort is the next pass's, not a fresh one built by the old pass: it reads the other three and reaches zero.
    expect(await f.service.syncProject(f.project.id, true)).toMatchObject({ checked: 3, deferred: 0 });
    expect(f.read().sort()).toEqual(numbers);
  });

  it("keeps the whole unread cohort on a quota pause and charges no attempt for reads that never committed", async () => {
    const f = setup(4);
    await f.configure({ titleDiscovery: false });
    const numbers = Array.from({ length: 12 }, (_, index) => 101 + index);
    for (const number of numbers) f.seed(number, "manual");
    f.client.snapshot.mockImplementation(async (repository: string, number: number) => {
      if (number === 106) throw new GithubDeferred(Date.now() + 60_000, "quota");
      await new Promise((resolve) => setTimeout(resolve, 20));
      return snap(repository, number);
    });
    const first = await f.service.syncProject(f.project.id, true);
    expect(first).toMatchObject({ checked: 5, deferred: 7, failures: 0, errors: [] });
    const attempts = f.data.attempts(f.project.id);
    for (const number of [106, 107, 108, 109])
      expect(attempts.get(prIdentity({ repository: "example/service", number }))?.lastAttemptAt ?? null).toBeNull();
    // The next forced invocation continues the same cohort: it reads only what is left.
    f.client.snapshot.mockClear();
    f.client.snapshot.mockImplementation(async (repository: string, number: number) => snap(repository, number));
    expect(await f.service.syncProject(f.project.id, true)).toMatchObject({ checked: 7, deferred: 0 });
    expect(f.read().sort()).toEqual([106, 107, 108, 109, 110, 111, 112]);
  });
});

describe("replay of a window of about 500 PRs at fixed latencies", () => {
  // Every title listing takes 4 s and every snapshot 2.5 s; only the number of reads in flight differs.
  async function replay(snapshotReads: number) {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(NOW);
    const f = setup(snapshotReads);
    await f.configure();
    const numbers = Array.from({ length: 500 }, (_, index) => index + 1);
    f.discover.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 4000));
      return Object.assign(f.recent(numbers), { complete: true, requests: 6 });
    });
    f.client.snapshot.mockImplementation(async (repository: string, number: number) => {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      return snap(repository, number);
    });
    const passes: { checked: number; deferred: number; seconds: number; phases: Record<string, number>; snapshots: number; discoveries: number }[] = [];
    for (let pass = 0; pass < 12; pass++) {
      const startedAt = Date.now();
      f.client.snapshot.mockClear();
      f.discover.mockClear();
      const run = f.service.syncProject(f.project.id, true);
      let done = false;
      void run.finally(() => { done = true; });
      while (!done) await vi.advanceTimersByTimeAsync(500);
      const result = await run;
      passes.push({ checked: result.checked, deferred: result.deferred, seconds: (Date.now() - startedAt) / 1000, phases: result.report!.phases, snapshots: f.client.snapshot.mock.calls.length, discoveries: f.discover.mock.calls.length });
      if (!result.deferred) break;
    }
    vi.useRealTimers();
    return passes;
  }

  it("finishes the whole forced cohort in two passes with four reads, where one read at a time needs at least seven", async () => {
    const before = await replay(1), after = await replay(4);
    if (process.env.REPLAY_OUT) writeFileSync(process.env.REPLAY_OUT, JSON.stringify({ before, after }, null, 2));
    expect(after.length).toBeLessThanOrEqual(2);
    expect(after.at(-1)!.deferred).toBe(0);
    expect(before.length).toBeGreaterThanOrEqual(7);
    expect(before.at(-1)!.deferred).toBe(0);
    // The same 500 reads in total, none repeated inside a cohort.
    expect(after.reduce((sum, pass) => sum + pass.checked, 0)).toBe(500);
    expect(before.reduce((sum, pass) => sum + pass.checked, 0)).toBe(500);
    // The pre-snapshot overhead is identical; what shrank is the snapshot phase.
    expect(after[0]!.phases["title discovery"]).toBe(before[0]!.phases["title discovery"]);
    expect(after[0]!.seconds).toBeLessThan(before[0]!.seconds + 1);
  }, 120_000);
});
