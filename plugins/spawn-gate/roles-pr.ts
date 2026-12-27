// GitHub side of role editing where the rules branch accepts only pull requests: one file, one branch, one PR that
// GitHub merges after its checks. The PR holds the text and its state; the rules folder is never written.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { z } from "zod";
import { findGh, githubHttps, runGit } from "./rules-core";
import type { Repo } from "./roles-git";

const REMOTE_MS = 30_000;
const DETECT_TTL_MS = 60_000;
const ENDED_SHOWN_MS = 24 * 60 * 60_000;

/** Runs `gh`. `token` signs the call in as the Push account. */
export type Gh = (args: string[], options?: { input?: string; token?: string }) => Promise<{ code: number; out: string; err: string }>;

export const runGh: Gh = (args, { input, token } = {}) => new Promise(done => {
  const gh = findGh();
  if (!gh) return done({ code: 127, out: "", err: "gh is not installed on the bb server" });
  const env = { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", ...(token ? { GH_TOKEN: token } : {}) };
  const child = execFile(gh, args, { timeout: REMOTE_MS, maxBuffer: 8 * 1024 * 1024, env }, (error, out, err) =>
    done({ code: error ? typeof error.code === "number" ? error.code : -1 : 0, out, err: err.trim() }));
  child.stdin?.end(input ?? "");
});

export const pullRequestState = z.object({
  number: z.number(), url: z.string(),
  state: z.enum(["checking", "failed", "conflict", "behind", "waiting", "merged", "closed"]),
  autoMerge: z.boolean(),
  /** The failed check, with up to three lines of why. */
  check: z.string().nullable(), checkUrl: z.string().nullable(), detail: z.array(z.string()),
}).strict();
export type PullRequestState = z.infer<typeof pullRequestState>;
export type RolePull = PullRequestState & { head: string; mergeCommit: string | null };

export type Target = { repo: Repo; account: string; owner: string; name: string; required: string[] };

class GhError extends Error {
  constructor(message: string, readonly status: number | null) { super(message); }
}

const parse = (text: string): any => { try { return JSON.parse(text); } catch { return null; } };
const failure = (result: { out: string; err: string }) => {
  const body = parse(result.out);
  const details = [body?.message, ...(Array.isArray(body?.errors) ? body.errors.map((item: any) => item?.message) : [])].filter(Boolean);
  const status = /HTTP (\d{3})/.exec(result.err)?.[1];
  return new GhError(details.join(": ") || result.err.replace(/^gh: /, "") || "gh failed", status ? Number(status) : null);
};

function session(gh: Gh, account: string) {
  let token: Promise<string | undefined> | undefined;
  const signIn = async () => {
    if (!account) return undefined;
    const result = await gh(["auth", "token", "--user", account]);
    if (result.code === 127) throw new Error(`A Push account is set, but ${result.err}.`);
    const value = result.out.trim();
    if (result.code !== 0 || !value) throw new Error(`gh has no token for the account ${account}. Run gh auth login on the bb server, or change Push account.`);
    return value;
  };
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    token ??= signIn();
    const result = await gh(["api", path, "-X", method, ...(body ? ["--input", "-"] : [])],
      { token: await token, ...(body ? { input: JSON.stringify(body) } : {}) });
    if (result.code !== 0) throw failure(result);
    return parse(result.out);
  };
  const graphql = async (query: string, variables: Record<string, unknown>) => (await call("POST", "graphql", { query, variables })).data;
  return { call, graphql };
}

/** The GitHub repository `origin` names, as it is configured or as Git rewrites it. */
async function githubOrigin(repo: Repo) {
  for (const args of [["config", "--get", "remote.origin.url"], ["remote", "get-url", "origin"]]) {
    const result = await runGit(repo.clone, args, 10_000);
    const url = result.code === 0 ? githubHttps(result.out.trim()) : null;
    if (url) {
      const [owner = "", name = ""] = url.slice("https://github.com/".length).split("/");
      return { owner, name };
    }
  }
  return null;
}

const segments = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/** One branch per role file, so that the next save updates the same PR. */
export function editBranch(base: string, file: string) {
  const name = posix.basename(file, posix.extname(file)).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  return `spawn-gate/${createHash("sha256").update(`${base}\0${file}`).digest("hex").slice(0, 12)}-${name || "role"}`;
}

const pullFields = `number url state isCrossRepository mergedAt closedAt mergeCommit { oid } headRefOid mergeable mergeStateStatus
  autoMergeRequest { enabledAt }
  commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
    __typename
    ... on CheckRun { name status conclusion detailsUrl title summary annotations(first: 10) { nodes { path message annotationLevel location { start { line } } } } }
    ... on StatusContext { context state targetUrl description }
  } } } } } }`;

/** A check as the page needs it. */
function checkOf(node: any) {
  if (node.__typename === "StatusContext") {
    const state = node.state === "SUCCESS" ? "passed" : node.state === "FAILURE" || node.state === "ERROR" ? "failed" : "pending";
    return { name: String(node.context), state, url: node.targetUrl ?? null, detail: [node.description].filter(Boolean) as string[] };
  }
  const state = node.status !== "COMPLETED" ? "pending" : ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(node.conclusion) ? "passed" : "failed";
  const annotations: string[] = (node.annotations?.nodes ?? [])
    // GitHub Actions adds the exit code to every failed step; it names no cause.
    .filter((item: any) => item.annotationLevel === "FAILURE" && !/^Process completed with exit code \d+\.?$/.test(item.message))
    .slice(0, 3)
    .map((item: any) => item.path && item.path !== ".github" ? `${item.path}:${item.location?.start?.line ?? 1} ${item.message}` : item.message);
  const summary = [node.title, node.summary].find(Boolean);
  return { name: String(node.name), state, url: node.detailsUrl ?? null, detail: annotations.length ? annotations : summary ? [String(summary)] : [] };
}

function stateOf(node: any, required: string[]): RolePull | null {
  const base = { number: node.number, url: node.url, head: node.headRefOid, mergeCommit: node.mergeCommit?.oid ?? null,
    autoMerge: Boolean(node.autoMergeRequest), check: null, checkUrl: null, detail: [] as string[] };
  if (node.state !== "OPEN") {
    const ended = Date.parse(node.state === "MERGED" ? node.mergedAt : node.closedAt);
    return Date.now() - ended < ENDED_SHOWN_MS ? { ...base, state: node.state === "MERGED" ? "merged" : "closed" } : null;
  }
  if (node.mergeable === "CONFLICTING" || node.mergeStateStatus === "DIRTY") return { ...base, state: "conflict" };
  const checks = (node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? []).map(checkOf) as ReturnType<typeof checkOf>[];
  // With required checks known by name, only their failure stops the merge.
  const failed = checks.find(check => check.state === "failed" && (required.length ? required.includes(check.name) : node.mergeStateStatus === "BLOCKED"));
  if (failed) {
    return { ...base, state: "failed", check: failed.name, checkUrl: failed.url, detail: failed.detail.map(line => line.slice(0, 300)) };
  }
  if (node.mergeStateStatus === "BEHIND") return { ...base, state: "behind" };
  if (!base.autoMerge) return { ...base, state: "waiting" };
  const running = node.mergeable === "UNKNOWN" || node.mergeStateStatus === "UNKNOWN"
    || checks.some(check => check.state === "pending") || required.some(name => !checks.some(check => check.name === name));
  return { ...base, state: !running && node.mergeStateStatus === "BLOCKED" ? "waiting" : "checking" };
}

export function createRolePulls(gh: Gh, warn: (line: string) => void) {
  const detected = new Map<string, { at: number; target: Target | null }>();

  async function probe(repo: Repo, account: string, owner: string, name: string): Promise<Target | null> {
    const { call } = session(gh, account), at = `repos/${owner}/${name}`, branch = encodeURIComponent(repo.branch);
    const [rules, classic] = await Promise.all([
      call("GET", `${at}/rules/branches/${branch}?per_page=100`).catch((error: unknown) => {
        // A private repository without rulesets on its plan can have none.
        if (error instanceof GhError && /Upgrade to GitHub/i.test(error.message)) return [];
        throw error;
      }),
      call("GET", `${at}/branches/${branch}/protection`).catch((error: unknown) => {
        // Unprotected, or a token without admin rights: classic protection is not visible.
        if (error instanceof GhError && (error.status === 404 || error.status === 403) && !/rate limit/i.test(error.message)) return null;
        throw error;
      }),
    ]);
    const guards = (rules as any[]).filter(rule => rule.type === "pull_request" || rule.type === "required_status_checks");
    const checks = classic?.required_status_checks;
    if (!guards.length && !checks && !classic?.required_pull_request_reviews) return null;
    const required = [
      ...guards.flatMap(rule => rule.parameters?.required_status_checks?.map((item: any) => item.context) ?? []),
      ...(checks?.contexts ?? []),
      ...(checks?.checks?.map((item: any) => item.context) ?? []),
    ];
    return { repo, account, owner, name, required: [...new Set<string>(required)] };
  }

  return {
    /**
     * Where a save of this branch goes: a pull request (the target) or a direct push (null). With a Push account a
     * GitHub origin that cannot be asked throws; without one it counts as direct push.
     */
    async detect(repo: Repo, account: string): Promise<Target | null> {
      const key = JSON.stringify([repo.clone, repo.branch, account]);
      const hit = detected.get(key);
      if (hit && Date.now() - hit.at < DETECT_TTL_MS) return hit.target;
      let target: Target | null;
      try {
        const origin = await githubOrigin(repo);
        target = origin && await probe(repo, account, origin.owner, origin.name);
      } catch (error) {
        if (account) throw error;
        return null;
      }
      detected.set(key, { at: Date.now(), target });
      return target;
    },

    open(target: Target) {
      const { call, graphql } = session(gh, target.account);
      const { owner, name } = target, base = target.repo.branch, at = `repos/${owner}/${name}`;
      const openPull = async (branch: string) =>
        (await call("GET", `${at}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&base=${encodeURIComponent(base)}&state=open`))[0] ?? null;

      return {
        async tip(): Promise<string> {
          return (await call("GET", `${at}/git/ref/heads/${segments(base)}`)).object.sha;
        },

        /** The text of `file` at `commit`, or null when the commit has no such file. */
        async read(commit: string, file: string): Promise<string | null> {
          let found: any;
          try { found = await call("GET", `${at}/contents/${segments(file)}?ref=${commit}`); }
          catch (error) {
            if (error instanceof GhError && error.status === 404) return null;
            throw error;
          }
          if (found?.type !== "file" || found.encoding !== "base64") throw new Error(`${file} is not a regular file on ${base}.`);
          return Buffer.from(found.content, "base64").toString("utf8");
        },

        /** The newest PR of each file's branch that the page still shows. */
        async states(files: string[]): Promise<Map<string, RolePull>> {
          const heads = files.map((file, i) => [`h${i}`, editBranch(base, file)] as const);
          const data = await graphql(`query($owner: String!, $name: String!, $base: String!${heads.map(([key]) => `, $${key}: String!`).join("")}) {
            repository(owner: $owner, name: $name) {
              ${heads.map(([key], i) => `f${i}: pullRequests(headRefName: $${key}, baseRefName: $base, first: 10, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { ${pullFields} } }`).join("\n")}
            }
          }`, { owner, name, base, ...Object.fromEntries(heads) });
          const found = new Map<string, RolePull>();
          files.forEach((file, i) => {
            // A fork can name its branch the same; its text is never ours.
            const node = data.repository[`f${i}`].nodes.find((item: any) => !item.isCrossRepository);
            const pull = node && stateOf(node, target.required);
            if (pull) found.set(file, pull);
          });
          return found;
        },

        /** Puts `text` on the file's branch as one commit on `tip`, opens its PR and asks GitHub to merge it. */
        async propose(tip: string, file: string, text: string, subject: string) {
          const { repository } = await graphql(`query($owner: String!, $name: String!) {
            repository(owner: $owner, name: $name) { autoMergeAllowed squashMergeAllowed mergeCommitAllowed }
          }`, { owner, name });
          if (!repository.autoMergeAllowed) throw new Error(`"Allow auto-merge" is off for ${owner}/${name}. Turn it on in the repository's settings, then save again.`);
          const user = await call("GET", "user");
          const identity = { name: user.login, email: `${user.id}+${user.login}@users.noreply.github.com` };
          const parent = await call("GET", `${at}/git/commits/${tip}`);
          const tree = await call("POST", `${at}/git/trees`, { base_tree: parent.tree.sha, tree: [{ path: file, mode: "100644", type: "blob", content: text }] });
          const commit = await call("POST", `${at}/git/commits`, { message: subject, tree: tree.sha, parents: [tip], author: identity, committer: identity });
          const branch = editBranch(base, file);
          try { await call("PATCH", `${at}/git/refs/heads/${segments(branch)}`, { sha: commit.sha, force: true }); }
          catch (error) {
            if (!(error instanceof GhError && (error.status === 404 || error.status === 422))) throw error;
            await call("POST", `${at}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha });
          }
          const pull = await openPull(branch)
            ?? await call("POST", `${at}/pulls`, { title: subject, head: branch, base, body: "Edited on the Spawn Gate page." });
          if (pull.auto_merge) return;
          const mergeMethod = repository.squashMergeAllowed ? "SQUASH" : repository.mergeCommitAllowed ? "MERGE" : "REBASE";
          // No authorEmail: GitHub refuses auto-merge with a noreply one as not verified.
          const input = { pullRequestId: pull.node_id, mergeMethod, expectedHeadOid: commit.sha };
          const mutate = (mutation: string, type: string) =>
            graphql(`mutation($input: ${type}!) { ${mutation}(input: $input) { clientMutationId } }`, { input });
          // A refusal stays visible as the state of the open PR.
          const refused = (error: unknown) => warn(`PR #${pull.number} of ${owner}/${name}: ${error instanceof Error ? error.message : error}`);
          try { await mutate("enablePullRequestAutoMerge", "EnablePullRequestAutoMergeInput"); }
          catch (error) {
            // Nothing is left to wait for; the branch rules still gate the merge.
            if (error instanceof Error && /(clean|unstable|has.hooks) status/i.test(error.message)) {
              await mutate("mergePullRequest", "MergePullRequestInput").catch(refused);
            } else refused(error);
          }
        },

        /** Closes the file's open PR and deletes its branch. */
        async drop(file: string) {
          const branch = editBranch(base, file), pull = await openPull(branch);
          if (!pull) return;
          await call("PATCH", `${at}/pulls/${pull.number}`, { state: "closed" });
          await call("DELETE", `${at}/git/refs/heads/${segments(branch)}`).catch((error: unknown) => {
            // The repository may already have deleted it.
            if (!(error instanceof GhError && (error.status === 404 || error.status === 422))) throw error;
          });
        },
      };
    },
  };
}
