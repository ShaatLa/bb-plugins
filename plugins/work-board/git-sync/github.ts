import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import {
  prSnapshotSchema,
  watchesDeploymentBase,
  type GitSyncConfig,
  type PrSnapshot,
} from "../shared/git-sync";
import type { RequestObservation } from "./pr-wait-metrics";
import { createQuotaGuard, type Priority, type QuotaGuard } from "./quota";
import { CACHE_BODY_BYTES, CACHE_MAX_AGE, type GithubHttpCache } from "./http-cache";
import { assertNoSecretsInValue } from "../shared/secret-guard";

const run = promisify(execFile);
const sha = z.string().regex(/^[a-f0-9]{40}$/i);
const pull = z.object({
  number: z.number().int().positive(),
  node_id: z.string(),
  html_url: z.string(),
  title: z.string(),
  state: z.enum(["open", "closed"]),
  draft: z.boolean().optional(),
  updated_at: z.string(),
  merged_at: z.string().nullable().optional(),
  merge_commit_sha: sha.nullable().optional(),
  mergeable: z.boolean().nullable().optional(),
  mergeable_state: z.string().optional(),
  head: z.object({ sha }),
  base: z.object({
    ref: z.string(),
    sha,
    repo: z.object({ full_name: z.string(), id: z.number(), default_branch: z.string().optional() }),
  }),
});
// Only the single-PR response carries these, so the list and the CI wait read `pull`.
const pullDetail = pull.extend({
  created_at: z.string().optional(),
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  changed_files: z.number().int().nonnegative().optional(),
});
const workflowRun = z.object({
  id: z.number(),
  workflow_id: z.number(),
  name: z.string().nullable(),
  head_sha: sha,
  head_branch: z.string().nullable(),
  event: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  html_url: z.string().url(),
  created_at: z.string(),
  updated_at: z.string().optional(),
  run_attempt: z.number().default(1),
  head_repository: z.object({ id: z.number() }).nullable(),
});
type WorkflowRun = z.infer<typeof workflowRun>;
type CheckState = PrSnapshot["checks"][number]["state"];
/** GitHub check-run status/conclusion as the state Work Board shows. */
function checkRunState(status: string, conclusion: string | null): CheckState {
  if (status !== "completed") return "pending";
  if (conclusion === "success") return "passed";
  if (["failure", "timed_out", "action_required", "startup_failure"].includes(conclusion ?? "")) return "failed";
  if (conclusion === "skipped") return "skipped";
  if (conclusion === "neutral") return "neutral";
  if (conclusion === "cancelled") return "cancelled";
  return "unknown";
}
const rawCheckRun = z.object({
  name: z.string(),
  head_sha: sha,
  status: z.string(),
  conclusion: z.string().nullable(),
  html_url: z.string().url().nullable(),
  started_at: z.string().nullable(),
  completed_at: z.string().nullable(),
  id: z.number(),
  app: z.object({ id: z.number(), slug: z.string().optional() }).nullable(),
  check_suite: z.object({ id: z.number() }).nullable().optional(),
});
const rawCheckSuite = z.object({ id: z.number(), head_branch: z.string().nullable(), app: z.object({ slug: z.string().optional() }).nullable() });
const rawStatus = z.object({ id: z.number().optional(), context: z.string(), state: z.string(), target_url: z.string().url().nullable() });
const GITHUB_ORIGIN = "https://api.github.com";
const ACCEPT = "application/vnd.github+json";
const API_VERSION = "2022-11-28";
const USER_AGENT = "bb-work-board";
const CACHE_PROJECTION_VERSION = 2;
const MEMORY_CACHE_BYTES = 8 * 1024 * 1024;
// Work Board never sends OTP; a future OTP-bearing transport must bypass validators and both caches.
const CACHE_VARY = new Set(["x-github-otp", "accept", "accept-encoding", "authorization", "cookie", "user-agent", "x-github-api-version", "x-requested-with"]);

const persistableResponses: readonly [RegExp, z.ZodType][] = [
  // With the open time and size: a body saved without them is read again, or a 304 would keep them unknown.
  [/^\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/, pullDetail.required({ created_at: true, additions: true, deletions: true, changed_files: true })],
  [/^\/repos\/[^/]+\/[^/]+\/pulls$/, z.array(pull)],
  // With the suite, which keeps same-named checks of separate runs apart.
  [/^\/repos\/[^/]+\/[^/]+\/commits\/[a-f0-9]{40}\/check-runs$/i, z.object({ check_runs: z.array(rawCheckRun.required({ check_suite: true })) })],
  // With the id: a body saved without it is read again, or the same status would later look like a new one.
  [/^\/repos\/[^/]+\/[^/]+\/commits\/[a-f0-9]{40}\/statuses$/i, z.array(rawStatus.required({ id: true }))],
  [/^\/repos\/[^/]+\/[^/]+\/actions\/runs$/, z.object({ total_count: z.number().optional(), workflow_runs: z.array(workflowRun) })],
  [/^\/repos\/[^/]+\/[^/]+\/actions\/runs\/\d+$/, workflowRun],
];
const countedRunPage = z.object({ total_count: z.number(), workflow_runs: z.array(workflowRun) });
function responseProjection(url: URL) {
  if (url.pathname.endsWith("/actions/runs") && url.searchParams.has("created")) return countedRunPage;
  return persistableResponses.find(([pattern]) => pattern.test(url.pathname))?.[1];
}
const validEtag = (etag: string | null | undefined): etag is string =>
  Boolean(etag && etag.length <= 512 && /^[!-~]+$/.test(etag));
const cacheable = (response: Response) =>
  !response.headers.get("cache-control")?.split(",").some(value => value.trim().toLowerCase() === "no-store") &&
  (response.headers.get("vary") ?? "").split(",").every(value => !value.trim() || CACHE_VARY.has(value.trim().toLowerCase()));
type CachePair = { etag: string; body: unknown };
type MemoryPair = CachePair & { bytes: number; validatedAt: number };

function validatedPair(schema: z.ZodType, stored: { etag: string; body: string; validatedAt: number }, now: number): CachePair | undefined {
  if (!validEtag(stored.etag) || stored.validatedAt > now || now - stored.validatedAt > CACHE_MAX_AGE || Buffer.byteLength(stored.body) > CACHE_BODY_BYTES)
    return undefined;
  try {
    const body = schema.parse(JSON.parse(stored.body));
    assertNoSecretsInValue(body, "GitHub cache body");
    return { etag: stored.etag, body };
  } catch { return undefined; }
}

const statusState = (state: string): CheckState =>
  state === "success" ? "passed" : ["error", "failure"].includes(state) ? "failed" : "pending";
/** Open PRs and the recently updated ones of a repository; `complete` is true only for a scan that reached the end of both listings. */
export type Discovery = z.infer<typeof pull>[] & { complete?: boolean; requests?: number; error?: unknown };
// The listing bound: 100 pages of 100, per listing.
const DISCOVERY_PAGES = 100;
export type RequiredRule = { context: string; appId: number | null };
/** One required-check rule set for a PR's CI wait; `required` is null when GitHub would not say. */
export type CiState = {
  url: string;
  headSha: string;
  state: "open" | "draft" | "closed" | "merged";
  dirty: boolean;
  readyAt: string | null;
  required: RequiredRule[] | null;
  checks: { name: string; app: string; appId: number | null; state: CheckState; url: string | null; startedAt: string | null }[];
  runs: { id: number; workflowId: number; name: string | null; status: string; conclusion: string | null; url: string; createdAt: string }[];
};
/** One check or status of a commit; `id` changes when it is rerun. */
export type CommitCheck = { name: string; appId: number | null; id: number | null; state: CheckState; url: string | null };
export type CommitRun = { id: number; workflowId: number; name: string | null; attempt: number; state: CheckState };
/**
 * What a commit's build is judged from. With `required` names only `checks` is read (`runs` confirms an empty one); without any,
 * `runs` are the push runs of the default branch for this SHA.
 */
export type CommitState = { required: string[]; checks: CommitCheck[]; runs: CommitRun[] };
export class GithubError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
/** A background request the quota guard refused: the work is deferred, not failed, and resumes once `until` passes. */
export class GithubDeferred extends GithubError {
  constructor(public readonly until: number, public readonly reason: string) {
    super(429, `GitHub background budget: ${reason}`);
  }
}
export async function githubToken(signal: AbortSignal) {
  if (process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim())
    return process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim();
  for (const command of ["gh", "/opt/homebrew/bin/gh", "/usr/local/bin/gh"]) {
    try {
      const { stdout } = await run(
        command,
        ["auth", "token", "--hostname", "github.com"],
        { signal, timeout: 5000, maxBuffer: 16384 },
      );
      if (stdout.trim()) return stdout.trim();
    } catch {
      signal.throwIfAborted();
    }
  }
}
export function createGithubClient(options: {
  token: () => Promise<string | undefined>;
  signal: AbortSignal;
  fetcher?: typeof fetch;
  /** Default priority of the requests this client sends; scheduled work is "background", an explicit action "foreground". */
  priority?: Priority;
  guard?: QuotaGuard;
  persistentCache?: GithubHttpCache;
  /** Reports every attempt actually sent (never a refused admission or a cache hit); used only by `pr wait`. */
  observe?: (event: RequestObservation) => void;
}) {
  const cached = new Map<string, MemoryPair>();
  const cacheRequests = new Map<string, { inFlight: number; newest: symbol }>();
  let memoryBytes = 0;
  function forget(key: string) {
    memoryBytes -= cached.get(key)?.bytes ?? 0;
    cached.delete(key);
  }
  function remember(key: string, entry: MemoryPair) {
    forget(key);
    cached.set(key, entry);
    memoryBytes += entry.bytes;
    while (cached.size > 256 || memoryBytes > MEMORY_CACHE_BYTES) forget(cached.keys().next().value!);
  }
  const guard = options.guard ?? createQuotaGuard();
  let retryAt = 0;
  function withSignal(runSignal: AbortSignal, priority: Priority = options.priority ?? "foreground") {
  // A shared request belongs to one run; aborting it must not fail another run.
  const branchRequirements = new Map<
    string,
    { expires: number; value: Promise<{ protection: unknown; rules: unknown[] | null }> }
  >();
  const signal = AbortSignal.any([options.signal, runSignal]);
  // Page promises belong to one run and credential so cancellation and accounts stay isolated.
  const branchPages = new Map<string, Promise<unknown>>();
  // Every request this client sent (a redirect hop counts), for the pass report.
  let requestCount = 0, authenticatedNotModified = 0;
  async function request(path: string, body?: unknown, requestOptions?: { token?: { value: string | undefined }; referenceText?: true }): Promise<unknown> {
    if (Date.now() < retryAt)
      throw priority === "background" ? new GithubDeferred(retryAt, "rate limited") : new GithubError(429, "GitHub rate limit: retry later");
    signal.throwIfAborted();
    const token = requestOptions?.token ? requestOptions.token.value : await options.token();
    signal.throwIfAborted();
    const scope = createHash("sha256").update(token ?? "anonymous").digest("hex");
    const quota = `${scope}:${path === "/graphql" ? "graphql" : "core"}`;
    const get = body === undefined;
    const observe = (kind: RequestObservation["kind"], at: number) => {
      try { options.observe?.({ kind, path, at, authenticated: Boolean(token) }); } catch { /* Measuring must not change a request. */ }
    };
    const url = new URL(`${GITHUB_ORIGIN}${path}`);
    if (url.origin !== GITHUB_ORIGIN || url.username || url.password) throw new GithubError(502, "Unexpected GitHub URL");
    const projection = get && token && !requestOptions?.referenceText && options.persistentCache
      ? responseProjection(url)
      : undefined;
    const disk = projection ? options.persistentCache : undefined;
    const key = createHash("sha256").update(JSON.stringify([
      "work-board-github-rest", CACHE_PROJECTION_VERSION, token !== undefined, scope,
      url.href, ACCEPT, API_VERSION, USER_AGENT, projection ? "identity" : "", requestOptions?.referenceText ?? false,
    ])).digest("hex");
    const stored = disk?.load(key);
    const memory = get && !disk ? cached.get(key) : undefined;
    const now = Date.now();
    const previous = stored && projection ? validatedPair(projection, stored, now)
      : memory && memory.validatedAt <= now && now - memory.validatedAt <= CACHE_MAX_AGE ? memory : undefined;
    const stamp = Symbol();
    const active = get ? cacheRequests.get(key) ?? { inFlight: 0, newest: stamp } : undefined;
    if (active) {
      active.newest = stamp;
      active.inFlight++;
      cacheRequests.set(key, active);
    }

    try {
      let target = url;
      let conditional = previous;
      let redirects = 0;
      let recovered = false;
      for (;;) {
        const admitted = await guard.acquire(quota, priority, signal);
        if (!admitted.ok) throw new GithubDeferred(admitted.until, admitted.reason);
        requestCount++;
        const sentAt = Date.now();
        observe("sent", sentAt);
        const hop = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
        let response: Response;
        try {
          response = await Promise.race([(options.fetcher ?? fetch)(target.href, {
            method: get ? "GET" : "POST",
            redirect: "manual",
            signal: hop,
            headers: {
              Accept: ACCEPT,
              "X-GitHub-Api-Version": API_VERSION,
              "User-Agent": USER_AGENT,
              ...(projection ? { "Accept-Encoding": "identity" } : {}),
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
              ...(conditional ? { "If-None-Match": conditional.etag } : {}),
              ...(!get ? { "Content-Type": "application/json" } : {}),
            },
            ...(!get ? { body: JSON.stringify(body) } : {}),
          }), new Promise<never>((_, reject) => hop.addEventListener("abort", () => reject(hop.reason), { once: true }))]);
        } catch (error) {
          admitted.done();
          observe("unknown", sentAt);
          throw error;
        }
        const authenticatedConditional = Boolean(token && conditional);
        admitted.done(response, authenticatedConditional);
        if (response.status === 304 && authenticatedConditional) { authenticatedNotModified++; observe("not-modified", sentAt); }
        signal.throwIfAborted();

        if (response.status === 304 && get) {
          if (conditional) {
            if (active?.newest === stamp) {
              if (stored) {
                if (cacheable(response)) disk?.renew(key, stored.generation, Date.now());
                else disk?.replace(key, stored.generation, null, Date.now());
              } else if (memory) {
                if (cacheable(response)) remember(key, { ...memory, validatedAt: Date.now() });
                else forget(key);
              }
            }
            return conditional.body;
          }
          if (recovered) throw new GithubError(502, "GitHub returned 304 without a cached response");
          recovered = true;
          continue;
        }
        if ([301, 302, 307, 308].includes(response.status)) {
          const next = new URL(response.headers.get("location") ?? "", target);
          if (++redirects >= 4 || next.origin !== GITHUB_ORIGIN || next.username || next.password)
            throw new GithubError(502, "Unexpected GitHub redirect");
          target = next;
          conditional = undefined;
          continue;
        }
        if (
          response.status === 429 ||
          (response.status === 403 &&
            (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")))
        ) {
          retryAt = Math.max(
            Date.now() + 60_000,
            (Number(response.headers.get("x-ratelimit-reset")) || 0) * 1000,
            Date.now() + (Number(response.headers.get("retry-after")) || 0) * 1000,
          );
          guard.block(quota, retryAt);
          throw new GithubError(429, "GitHub rate limit: retry later");
        }
        if (!response.ok)
          throw new GithubError(response.status, `GitHub request failed (HTTP ${response.status})`);
        const result: unknown = await response.json();
        signal.throwIfAborted();
        if (active?.newest === stamp) {
          const etag = response.headers.get("etag");
          const usable = response.status === 200 && redirects === 0 && validEtag(etag) && cacheable(response);
          if (disk && projection) {
            let pair: { etag: string; body: string } | null = null;
            if (usable && etag) {
              try {
                const projected = projection.parse(result);
                assertNoSecretsInValue({ etag, body: projected }, "GitHub cache response");
                const serialized = JSON.stringify(projected);
                if (Buffer.byteLength(serialized) <= CACHE_BODY_BYTES) pair = { etag, body: serialized };
              } catch { /* Leave the live response to its caller's normal parser. */ }
            }
            disk.replace(key, stored?.generation, pair, Date.now());
          } else if (usable && etag) {
            const bytes = Buffer.byteLength(JSON.stringify(result));
            if (bytes <= CACHE_BODY_BYTES) remember(key, { etag, body: result, bytes, validatedAt: Date.now() });
            else forget(key);
          } else {
            forget(key);
          }
        }
        return result;
      }
    } finally {
      if (active && --active.inFlight === 0) cacheRequests.delete(key);
    }
  }
  async function optional(path: string, body?: unknown) {
    try {
      return await request(path, body);
    } catch (error) {
      if (
        error instanceof GithubError &&
        [401, 403, 404].includes(error.status)
      )
        return null;
      throw error;
    }
  }
  async function pages(path: string, field?: string) {
    const rows: unknown[] = [];
    for (let page = 1; page <= 20; page++) {
      const data = await request(
        `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
      );
      const batch = z
        .array(z.unknown())
        .parse(
          field ? z.record(z.string(), z.unknown()).parse(data)[field] : data,
        );
      rows.push(...batch);
      if (batch.length < 100) return rows;
    }
    throw new GithubError(
      422,
      "GitHub result exceeds 2000 rows; narrow the configured lookback",
    );
  }
  async function optionalPages(path: string): Promise<unknown[] | null> {
    const rows: unknown[] = [];
    for (let page = 1; page <= 20; page++) {
      const data = await optional(`${path}?per_page=100&page=${page}`);
      if (data === null) return null;
      const batch = z.array(z.unknown()).parse(data);
      rows.push(...batch);
      if (batch.length < 100) return rows;
    }
    throw new GithubError(422, "GitHub rule list exceeds 2000 entries");
  }
  async function requirements(repo: string, branch: string) {
    const token = await options.token();
    const scope = createHash("sha256").update(token ?? "anonymous").digest("hex");
    const key = `${scope}:${repo}:${branch}`;
    const existing = branchRequirements.get(key);
    if (existing && existing.expires > Date.now()) return existing.value;
    const value = Promise.all([
      // 404 means no classic protection or no required checks there (rulesets may still require some); only 401/403 is unknown.
      request(`/repos/${repo}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`).catch((error: unknown) => {
        if (error instanceof GithubError && error.status === 404) return { contexts: [], checks: [] };
        if (error instanceof GithubError && [401, 403].includes(error.status)) return null;
        throw error;
      }),
      optionalPages(`/repos/${repo}/rules/branches/${encodeURIComponent(branch)}`),
    ]).then(([protection, rules]) => ({ protection, rules }));
    branchRequirements.set(key, { expires: Date.now() + 30_000, value });
    while (branchRequirements.size > 128)
      branchRequirements.delete(branchRequirements.keys().next().value!);
    try {
      return await value;
    } catch (error) {
      if (branchRequirements.get(key)?.value === value) branchRequirements.delete(key);
      throw error;
    }
  }
  /**
   * Required status checks for a PR's base branch. The configured names are the default branch's checks, so they replace branch
   * protection and rulesets only there; on any other base they would never run.
   */
  async function requiredRules(base: z.infer<typeof pull>["base"], names: readonly string[]) {
    const repo = base.repo.full_name, baseRef = base.ref;
    const configured = baseRef === base.repo.default_branch ? names : [];
    let requirementsKnown = configured.length > 0;
    let required: RequiredRule[] | null = configured.length
      ? configured.map((context) => ({ context, appId: null }))
      : null;
    if (required === null) {
      const { protection, rules } = await requirements(repo, baseRef);
      requirementsKnown = protection !== null && rules !== null;
      if (protection !== null || rules !== null) {
        required = [];
        if (protection) {
          const value = z
            .object({
              contexts: z.array(z.string()).default([]),
              checks: z
                .array(
                  z.object({
                    context: z.string(),
                    app_id: z.number().nullable(),
                  }),
                )
                .default([]),
            })
            .parse(protection);
          required.push(
            ...(value.checks.length
              ? value.checks.map((check) => ({
                  context: check.context,
                  appId: check.app_id,
                }))
              : value.contexts.map((context) => ({ context, appId: null }))),
          );
        }
        if (rules)
          for (const value of z
            .array(
              z.object({
                type: z.string(),
                parameters: z.unknown().optional(),
              }),
            )
            .parse(rules))
            if (value.type === "required_status_checks")
              required.push(
                ...z
                  .object({
                    required_status_checks: z.array(
                      z.object({
                        context: z.string(),
                        integration_id: z.number().nullable().optional(),
                      }),
                    ),
                  })
                  .parse(value.parameters)
                  .required_status_checks.map((check) => ({
                    context: check.context,
                    appId: check.integration_id ?? null,
                  })),
              );
      }
    }
    return { required, requirementsKnown };
  }
  /** The PR state a CI wait judges: head, required rules, latest checks and workflow runs of that head. */
  async function ciState(repository: string, number: number, configured: readonly string[] = []): Promise<CiState> {
    const pr = pull.parse(await request(`/repos/${repository}/pulls/${number}`));
    const repo = pr.base.repo.full_name, head = pr.head.sha;
    const latest = new Map<string, { id: number; check: CiState["checks"][number] }>();
    for (const raw of await pages(`/repos/${repo}/commits/${head}/check-runs?filter=latest`, "check_runs")) {
      const check = rawCheckRun.parse(raw);
      if (check.head_sha !== head) continue;
      const key = `${check.app?.id ?? "unknown"}:${check.name}`;
      if ((latest.get(key)?.id ?? -1) > check.id) continue;
      latest.set(key, { id: check.id, check: { name: check.name, app: check.app?.slug ?? "unknown", appId: check.app?.id ?? null, state: checkRunState(check.status, check.conclusion), url: check.html_url, startedAt: check.started_at } });
    }
    const checks = [...latest.values()].map((value) => value.check);
    const contexts = new Set<string>();
    for (const raw of await pages(`/repos/${repo}/commits/${head}/statuses`)) {
      const value = rawStatus.parse(raw);
      if (contexts.has(value.context)) continue;
      contexts.add(value.context);
      checks.push({ name: value.context, app: "commit-status", appId: null, state: statusState(value.state), url: value.target_url, startedAt: null });
    }
    const { required, requirementsKnown } = await requiredRules(pr.base, configured);
    const runs = z.object({ workflow_runs: z.array(workflowRun) })
      .parse(await request(`/repos/${repo}/actions/runs?head_sha=${head}&per_page=100`)).workflow_runs
      .filter((value) => value.head_sha === head)
      .map((value) => ({ id: value.id, workflowId: value.workflow_id, name: value.name, status: value.status, conclusion: value.conclusion, url: value.html_url, createdAt: value.created_at }));
    let readyAt: string | null = null;
    for (const raw of await pages(`/repos/${repo}/issues/${number}/events`)) {
      const event = z.object({ event: z.string(), created_at: z.string() }).safeParse(raw);
      if (event.success && event.data.event === "ready_for_review" && (readyAt === null || event.data.created_at > readyAt)) readyAt = event.data.created_at;
    }
    return {
      url: pr.html_url,
      headSha: head,
      state: pr.merged_at ? "merged" : pr.state === "closed" ? "closed" : pr.draft ? "draft" : "open",
      dirty: pr.mergeable_state === "dirty",
      readyAt,
      required: requirementsKnown ? required ?? [] : null,
      checks,
      runs,
    };
  }
  /**
   * The build of one commit pushed without a PR. With `configured` names its check runs and statuses are read; without any, the push
   * runs of the default branch. Branch protection and rulesets are not read.
   */
  async function commitState(repository: string, commit: string, configured: readonly string[]): Promise<CommitState> {
    const required = [...new Set(configured)];
    let branch: string | undefined;
    const defaultBranch = async () => branch ??= z.object({ default_branch: z.string() }).parse(await request(`/repos/${repository}`)).default_branch;
    const pushed = async () => {
      const name = await defaultBranch();
      // A tag push carries the tag as its head branch, so the branch filter leaves it out.
      return (await pages(`/repos/${repository}/actions/runs?head_sha=${commit}&event=push`, "workflow_runs"))
        .map((raw) => workflowRun.parse(raw))
        .filter((value) => value.head_sha === commit && value.event === "push" && value.head_branch === name)
        .map((value) => ({ id: value.id, workflowId: value.workflow_id, name: value.name, attempt: value.run_attempt, state: checkRunState(value.status, value.conclusion) }));
    };
    if (!required.length) return { required, checks: [], runs: await pushed() };
    const found = (await pages(`/repos/${repository}/commits/${commit}/check-runs?filter=latest`, "check_runs"))
      .map((raw) => rawCheckRun.parse(raw))
      .filter((check) => check.head_sha === commit);
    // An Actions suite is one workflow run of one ref; runs of other branches and tags are not this push. Another app keeps one
    // suite per commit, named after whichever ref came first, so its branch says nothing.
    const elsewhere = new Set<number>();
    if (found.some((check) => check.app?.slug === "github-actions")) {
      const name = await defaultBranch();
      for (const raw of await pages(`/repos/${repository}/commits/${commit}/check-suites`, "check_suites")) {
        const suite = rawCheckSuite.parse(raw);
        if (suite.app?.slug === "github-actions" && suite.head_branch !== null && suite.head_branch !== name) elsewhere.add(suite.id);
      }
    }
    // `filter=latest` already leaves earlier attempts out. Jobs can share a name even inside one suite (a matrix), so every run it
    // returns is judged; the ID only drops a run that two pages both list.
    const byId = new Map<number, CommitCheck>();
    for (const check of found) {
      const suite = check.check_suite?.id;
      if (suite !== undefined && elsewhere.has(suite)) continue;
      byId.set(check.id, { id: check.id, name: check.name, appId: check.app?.id ?? null, state: checkRunState(check.status, check.conclusion), url: check.html_url });
    }
    const checks: CommitCheck[] = [...byId.values()];
    const contexts = new Set<string>();
    for (const raw of await pages(`/repos/${repository}/commits/${commit}/statuses`)) {
      const value = rawStatus.parse(raw);
      if (contexts.has(value.context)) continue;
      contexts.add(value.context);
      checks.push({ name: value.context, appId: null, id: value.id ?? null, state: statusState(value.state), url: value.target_url });
    }
    // Nothing reported yet: the runs tell "not started" from "started, nothing reported".
    return { required, checks, runs: checks.length ? [] : await pushed() };
  }
  /**
   * Open PRs of any age plus the PRs updated since the cutoff. A scan that hits the page bound or fails after reading
   * something still returns what it found, with `complete` false: absence from it proves nothing.
   * `requests` counts the listing pages read, for the pass report.
   */
  async function discover(repository: string, days: number): Promise<Discovery> {
    const rows = new Map<number, z.infer<typeof pull>>();
    // One cutoff per scan, so every page is judged against the same instant.
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    let complete = true, failure: unknown, requests = 0;
    const scan = async (query: string, keep: (value: z.infer<typeof pull>) => boolean, last: (batch: z.infer<typeof pull>[]) => boolean) => {
      for (let page = 1; ; page++) {
        if (page > DISCOVERY_PAGES) { complete = false; return; }
        requests++;
        const batch = z.array(pull).parse(await request(`/repos/${repository}/pulls?${query}&per_page=100&page=${page}`));
        for (const value of batch) if (keep(value)) rows.set(value.number, value);
        if (batch.length < 100 || last(batch)) return;
      }
    };
    try {
      await scan("state=open&sort=created&direction=asc", () => true, () => false);
      await scan("state=all&sort=updated&direction=desc", (value) => value.updated_at >= cutoff, (batch) => batch.at(-1)!.updated_at < cutoff);
    } catch (error) {
      // An abort is the caller's stop, and a scan that read nothing has no partial result to give.
      if (signal.aborted || !rows.size) throw error;
      complete = false;
      failure = error;
    }
    return Object.assign([...rows.values()], { complete, requests, ...(failure === undefined ? {} : { error: failure }) });
  }
  async function branchPage(path: string) {
    signal.throwIfAborted();
    const token = await options.token();
    signal.throwIfAborted();
    const scope = createHash("sha256").update(token ?? "anonymous").digest("hex");
    const key = `${scope}:${path}`;
    let value = branchPages.get(key);
    if (!value) {
      value = request(path, undefined, { token: { value: token } });
      if (branchPages.size >= 256) branchPages.delete(branchPages.keys().next().value!);
      branchPages.set(key, value);
      value.catch(() => { if (branchPages.get(key) === value) branchPages.delete(key); });
    }
    return value;
  }
  async function coverage(
    pr: z.infer<typeof pull>,
    config: GitSyncConfig,
  ): Promise<PrSnapshot["coverage"]> {
    if (
      !pr.merged_at ||
      !pr.merge_commit_sha ||
      !config.postMergeWorkflows.length ||
      !watchesDeploymentBase(config, pr.base.ref)
    )
      return [];
    if (Date.now() - Date.parse(pr.merged_at) > config.postMergeDays * 86400000)
      return [];
    const repo = pr.base.repo.full_name;
    const runs: WorkflowRun[] = [];
    for (const event of ["push", "workflow_dispatch"]) {
      for (let page = 1; page <= 20; page++) {
        const batch = z
          .object({ workflow_runs: z.array(workflowRun) })
          .parse(
            await branchPage(
              `/repos/${repo}/actions/runs?event=${event}&branch=${encodeURIComponent(pr.base.ref)}&per_page=100&page=${page}`,
            ),
          ).workflow_runs;
        runs.push(...batch.filter(
          (value) =>
            value.head_repository?.id === pr.base.repo.id &&
            value.head_branch === pr.base.ref &&
            value.event === event &&
            value.created_at >= pr.merged_at!,
        ));
        if (batch.length < 100 || batch.some((value) => value.created_at < pr.merged_at!))
          break;
        if (page === 20)
          throw new GithubError(422, "Post-merge run window exceeds 2000 rows");
      }
    }
    const observations: PrSnapshot["coverage"] = [];
    for (const workflow of config.postMergeWorkflows)
      observations.push(
        await (async () => {
          const selected = runs
            .filter(
              (value) =>
                value.name === workflow ||
                String(value.workflow_id) === workflow,
            )
            .sort((a, b) => b.id - a.id || b.run_attempt - a.run_attempt);
          const empty = {
            workflow,
            state: "pending" as const,
            runId: null,
            sha: null,
            url: null,
            superseded: false,
            originalRunId: null,
          };
          if (new Set(selected.map((value) => value.workflow_id)).size > 1)
            return { ...empty, state: "unknown" as const };
          const direct = selected.find(
            (value) => value.head_sha === pr.merge_commit_sha,
          );
          const state = (
            value: WorkflowRun,
          ): "pending" | "passed" | "failed" | "skipped" =>
            value.status !== "completed" || value.conclusion === "cancelled"
              ? "pending"
              : value.conclusion === "success"
                ? "passed"
                : ["neutral", "skipped"].includes(value.conclusion ?? "")
                  ? "skipped"
                  : [
                        "failure",
                        "timed_out",
                        "action_required",
                        "startup_failure",
                      ].includes(value.conclusion ?? "")
                    ? "failed"
                    : "pending";
          const result = (value: WorkflowRun, superseded: boolean) => ({
            workflow,
            state: state(value),
            runId: value.id,
            sha: value.head_sha,
            url: value.html_url,
            superseded,
            originalRunId: direct?.id ?? null,
            completedAt: value.status === "completed" ? value.updated_at ?? null : null,
            attempt: value.run_attempt,
          });
          const directFailed = direct !== undefined && state(direct) === "failed";
          if (direct && direct.conclusion !== "cancelled" && !directFailed)
            return result(direct, false);
          for (const value of selected.slice(0, 20)) {
            if (
              value.head_sha === pr.merge_commit_sha ||
              (direct && value.id <= direct.id) ||
              (directFailed && state(value) !== "passed")
            )
              continue;
            let comparison: string;
            try {
              comparison = z
                .object({ status: z.string() })
                .parse(
                  await request(
                    `/repos/${repo}/compare/${pr.merge_commit_sha}...${value.head_sha}`,
                  ),
                ).status;
            } catch (error) {
              // An optional ancestry check must not hide a known failed run.
              signal.throwIfAborted();
              if (!directFailed || (error instanceof GithubError && error.status === 429))
                throw error;
              continue;
            }
            if (comparison === "ahead" || (!directFailed && comparison === "identical"))
              return result(value, true);
          }
          return direct ? result(direct, false) : empty;
        })(),
      );
    return observations;
  }
  async function snapshot(
    repository: string,
    number: number,
    config: GitSyncConfig,
    previous?: PrSnapshot | null,
  ): Promise<PrSnapshot> {
    const pr = pullDetail.parse(
      await request(`/repos/${repository}/pulls/${number}`),
    );
    const repo = pr.base.repo.full_name;
    const sameComparison = previous?.headSha === pr.head.sha && previous.baseSha === pr.base.sha;
    let files: PrSnapshot["files"] = sameComparison ? previous.files : undefined;
    if (pr.state === "open") {
      if (sameComparison && previous.files) files = previous.files;
      else {
        const entries: NonNullable<PrSnapshot["files"]>["entries"] = [];
        let truncated = false;
        for (let page = 1; page <= 30; page++) {
          const batch = z.array(z.object({ filename: z.string(), status: z.enum(["added", "modified", "removed", "renamed"]), previous_filename: z.string().optional() })).parse(await request(`/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`));
          entries.push(...batch);
          if (batch.length < 100) break;
          if (page === 30) truncated = true;
        }
        files = { entries, truncated };
      }
    }
    const checks: PrSnapshot["checks"] = [];
    const latest = new Map<
      string,
      { order: number; check: PrSnapshot["checks"][number] }
    >();
    const checkData = await pages(
      `/repos/${repo}/commits/${pr.head.sha}/check-runs?filter=latest`,
      "check_runs",
    );
    for (const raw of checkData) {
      const check = rawCheckRun.parse(raw);
      if (check.head_sha !== pr.head.sha) continue;
      const key = `${check.app?.id ?? "unknown"}:${check.name}`;
      const before = latest.get(key);
      if (before && before.order > check.id) continue;
      const state = checkRunState(check.status, check.conclusion);
      latest.set(key, {
        order: check.id,
        check: {
          name: check.name,
          app: check.app?.slug ?? "unknown",
          appId: check.app?.id ?? null,
          sha: pr.head.sha,
          url: check.html_url,
          required: null,
          state,
        },
      });
    }
    checks.push(...[...latest.values()].map((value) => value.check));
    const statuses = await pages(
      `/repos/${repo}/commits/${pr.head.sha}/statuses`,
    );
    const contexts = new Set<string>();
    for (const raw of statuses) {
      const value = rawStatus.parse(raw);
      if (contexts.has(value.context)) continue;
      contexts.add(value.context);
      checks.push({
        name: value.context,
        app: "commit-status",
        appId: null,
        sha: pr.head.sha,
        url: value.target_url,
        state: statusState(value.state),
        required: null,
      });
    }
    const { required, requirementsKnown } = await requiredRules(pr.base, config.requiredChecks);
    if (required) {
      for (const check of checks)
        check.required = required.some(
          (rule) =>
            rule.context === check.name &&
            (rule.appId === null || rule.appId === check.appId),
        )
          ? true
          : requirementsKnown
            ? false
            : null;
      for (const rule of required)
        if (
          !checks.some(
            (check) =>
              check.name === rule.context &&
              (rule.appId === null || rule.appId === check.appId),
          )
        )
          checks.push({
            name: rule.context,
            app: "required",
            appId: rule.appId,
            sha: pr.head.sha,
            url: null,
            required: true,
            state: "pending",
          });
    }
    let review: string | null = null;
    let unresolvedThreads: number | null = null;
    let mergeState = pr.mergeable_state ?? null;
    const detail = await optional("/graphql", {
      query:
        "query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewDecision mergeStateStatus mergeQueueEntry{id enqueuedAt} autoMergeRequest{enabledAt} reviewThreads(first:100){nodes{isResolved} pageInfo{hasNextPage}}}}}",
      variables: {
        owner: repo.split("/")[0],
        repo: repo.split("/")[1],
        number,
      },
    });
    const parsed = z
      .object({
        data: z
          .object({
            repository: z
              .object({
                pullRequest: z
                  .object({
                    reviewDecision: z.string().nullable(),
                    mergeQueueEntry: z
                      .object({ id: z.string(), enqueuedAt: z.string().nullable().optional() })
                      .nullable()
                      .optional(),
                    autoMergeRequest: z
                      .object({ enabledAt: z.string() })
                      .nullable()
                      .optional(),
                    mergeStateStatus: z.string().nullable(),
                    reviewThreads: z.object({
                      nodes: z.array(z.object({ isResolved: z.boolean() })),
                      pageInfo: z.object({ hasNextPage: z.boolean() }),
                    }),
                  })
                  .nullable(),
              })
              .nullable(),
          })
          .nullable()
          .optional(),
      })
      .safeParse(detail);
    const details = parsed.success
      ? parsed.data.data?.repository?.pullRequest
      : null;
    // A field error can come with `mergeQueueEntry: null`; that null is not a known absence, so the queue reads as unknown.
    const queueErrors = z.object({ errors: z.array(z.object({ path: z.array(z.union([z.string(), z.number()])).optional() }).passthrough()).optional() }).passthrough().safeParse(detail);
    const queueUnknown = !queueErrors.success || (queueErrors.data.errors ?? []).some((error) => !error.path || error.path.includes("mergeQueueEntry"));
    if (details) {
      review = details.reviewDecision;
      mergeState = details.mergeStateStatus;
      if (!details.reviewThreads.pageInfo.hasNextPage)
        unresolvedThreads = details.reviewThreads.nodes.filter(
          (value) => !value.isResolved,
        ).length;
    }
    const ci = !checks.length
      ? "no_checks"
      : checks.some((check) => check.state === "failed")
        ? "failing"
        : checks.some((check) => ["pending", "cancelled"].includes(check.state))
          ? "pending"
          : checks.some((check) => check.state === "unknown")
            ? "unknown"
            : "passing";
    return prSnapshotSchema.parse({
      files,
      repository: repo,
      number,
      remoteId: pr.node_id,
      url: pr.html_url,
      title: pr.title,
      state: pr.merged_at
        ? "merged"
        : pr.state === "closed"
          ? "closed"
          : pr.draft
            ? "draft"
            : "open",
      headSha: pr.head.sha,
      baseSha: pr.base.sha,
      mergeSha: pr.merged_at ? pr.merge_commit_sha : null,
      mergedAt: pr.merged_at ?? null,
      openedAt: pr.created_at,
      additions: pr.additions,
      deletions: pr.deletions,
      changedFiles: pr.changed_files,
      baseBranch: pr.base.ref,
      updatedAt: pr.updated_at,
      observedAt: new Date().toISOString(),
      checks,
      requirementsKnown,
      ci,
      mergeState,
      mergeable: pr.mergeable ?? null,
      review,
      inMergeQueue:
        details?.mergeQueueEntry === undefined || queueUnknown
          ? null
          : details.mergeQueueEntry !== null,
      queueEntryId: details?.mergeQueueEntry === undefined || queueUnknown ? undefined : details.mergeQueueEntry?.id ?? null,
      queueEnqueuedAt: details?.mergeQueueEntry?.enqueuedAt ?? null,
      autoMerge:
        details?.autoMergeRequest === undefined
          ? null
          : details.autoMergeRequest !== null,
      unresolvedThreads,
      coverage: await coverage(pr, config),
    });
  }
  async function referenceText(repository: string, number: number): Promise<string> {
    const pr = z.object({
      title: z.string(),
      body: z.string().nullable(),
      head: z.object({ ref: z.string() }),
    }).parse(await request(`/repos/${repository}/pulls/${number}`, undefined, { referenceText: true }));
    return [pr.title, pr.head.ref, pr.body ?? ""].join("\n");
  }
  /** A GraphQL response; top-level errors throw, since a partial `data` would read as a known answer. */
  async function graphql(body: unknown): Promise<unknown> {
    const response = await request("/graphql", body);
    const failed = z.object({ errors: z.array(z.object({ message: z.string() }).passthrough()).min(1) }).safeParse(response);
    if (failed.success) throw new Error(`GitHub GraphQL error: ${failed.data.errors.map((error) => error.message).join("; ")}`);
    return response;
  }
  /**
   * A PR's merge-queue additions and removals among its last 50 such timeline items, in GitHub's oldest-first order; `truncated`
   * when older ones exist. An unreadable item stays as a null gap, so the caller never pairs events across it.
   */
  async function queueTimeline(repository: string, number: number): Promise<QueueTimeline> {
    const [owner, name] = repository.split("/");
    const data = z.object({ data: z.object({ repository: z.object({ pullRequest: z.object({ timelineItems: z.object({
      pageInfo: z.object({ hasPreviousPage: z.boolean() }),
      nodes: z.array(z.object({
        __typename: z.string(), id: z.string(), createdAt: z.string(), reason: z.string().nullable(), beforeCommit: z.object({ oid: z.string() }).nullable(),
      }).partial().nullable()),
    }) }).nullable() }).nullable() }) }).parse(await graphql({
      query: "query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){timelineItems(last:50,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT]){pageInfo{hasPreviousPage} nodes{__typename ... on AddedToMergeQueueEvent{id createdAt} ... on RemovedFromMergeQueueEvent{id createdAt reason beforeCommit{oid}}}}}}}",
      variables: { owner, repo: name, number },
    }));
    const timeline = data.data.repository?.pullRequest?.timelineItems;
    const events = (timeline?.nodes ?? []).map((node): QueueEvent | null => {
      if (!node?.id || !node.createdAt) return null;
      if (node.__typename === "AddedToMergeQueueEvent") return { kind: "added", id: node.id, createdAt: node.createdAt, reason: null, beforeCommit: null };
      if (node.__typename === "RemovedFromMergeQueueEvent") return { kind: "removed", id: node.id, createdAt: node.createdAt, reason: node.reason ?? null, beforeCommit: node.beforeCommit?.oid ?? null };
      return null;
    });
    return { events, truncated: timeline?.pageInfo.hasPreviousPage ?? false };
  }
  /** Distinct failed check names among a commit's first 100 status contexts; null when the commit has no rollup. */
  async function failedChecks(repository: string, oid: string): Promise<FailedChecks | null> {
    const [owner, name] = repository.split("/");
    const data = z.object({ data: z.object({ repository: z.object({ object: z.object({ statusCheckRollup: z.object({ contexts: z.object({
      pageInfo: z.object({ hasNextPage: z.boolean() }),
      nodes: z.array(z.object({ __typename: z.string(), name: z.string(), conclusion: z.string().nullable(), context: z.string(), state: z.string() }).partial().nullable()),
    }) }).nullable().optional() }).nullable() }).nullable() }) }).parse(await graphql({
      query: "query($owner:String!,$repo:String!,$oid:GitObjectID!){repository(owner:$owner,name:$repo){object(oid:$oid){... on Commit{statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{__typename ... on CheckRun{name conclusion} ... on StatusContext{context state}}}}}}}}",
      variables: { owner, repo: name, oid },
    }));
    const rollup = data.data.repository?.object?.statusCheckRollup;
    if (!rollup) return null;
    const names = rollup.contexts.nodes.flatMap((node) =>
      node?.__typename === "CheckRun" && node.name && FAILED_CONCLUSIONS.includes(node.conclusion ?? "") ? [node.name]
        : node?.__typename === "StatusContext" && node.context && ["FAILURE", "ERROR"].includes(node.state ?? "") ? [node.context] : []);
    return { names: [...new Set(names)], hasNextPage: rollup.contexts.pageInfo.hasNextPage };
  }
  const deployRun = (value: WorkflowRun): DeployRun => ({ id: value.id, workflowId: value.workflow_id, name: value.name, headSha: value.head_sha, headBranch: value.head_branch, event: value.event, status: value.status, conclusion: value.conclusion, createdAt: value.created_at, updatedAt: value.updated_at ?? null, attempt: value.run_attempt });
  /** One page of a branch's runs of one event created in `range` (`lo..hi`, inclusive), newest first as GitHub lists them, with the total count. */
  const eventRuns = (event: "push" | "workflow_dispatch") => async (repository: string, branch: string, range: string, page: number) => {
    const data = z.object({ total_count: z.number(), workflow_runs: z.array(workflowRun) }).parse(await request(
      `/repos/${repository}/actions/runs?event=${event}&branch=${encodeURIComponent(branch)}&created=${encodeURIComponent(range)}&per_page=100&page=${page}`,
    ));
    return { total: data.total_count, runs: data.workflow_runs.map(deployRun) };
  };
  const pushRuns = eventRuns("push"), dispatchRuns = eventRuns("workflow_dispatch");
  async function workflowRunById(repository: string, id: number) {
    return deployRun(workflowRun.parse(await request(`/repos/${repository}/actions/runs/${id}`)));
  }
  async function compareStatus(repository: string, base: string, head: string) {
    return z.object({ status: z.string() }).parse(await request(`/repos/${repository}/compare/${base}...${head}`)).status;
  }
  return { discover, requests: () => requestCount, authenticated304s: () => authenticatedNotModified, snapshot, referenceText, ciState, commitState, queueTimeline, failedChecks, pushRuns, dispatchRuns, workflowRunById, compareStatus };
  }
  return { ...withSignal(options.signal), withSignal, quota: guard };
}
export const wholeSecond = (iso: string) => Math.floor(Date.parse(iso) / 1000) * 1000;
const FAILED_CONCLUSIONS = ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"];
export type QueueEvent = { kind: "added" | "removed"; id: string; createdAt: string; reason: string | null; beforeCommit: string | null };
export type QueueTimeline = { events: (QueueEvent | null)[]; truncated: boolean };
export type FailedChecks = { names: string[]; hasNextPage: boolean };
/** A departed entry's removal; `failed` is read only for a failed-checks removal. */
export type QueueRemoval = { id: string; createdAt: string; reason: string | null; failed?: FailedChecks };
export type DeployRun = { id: number; workflowId: number; name: string | null; headSha: string; headBranch: string | null; event: string; status: string; conclusion: string | null; createdAt: string; updatedAt: string | null; attempt: number };
type FullClient = ReturnType<typeof createGithubClient>;
/** The PR-event lookups are optional so a client that lacks them (an older test double) reads as "unavailable". */
export type GithubClient = Pick<FullClient, "discover" | "snapshot" | "referenceText"> & Partial<Pick<FullClient, "requests" | "authenticated304s" | "queueTimeline" | "failedChecks" | "commitState" | "pushRuns" | "dispatchRuns" | "workflowRunById" | "compareStatus">>;
