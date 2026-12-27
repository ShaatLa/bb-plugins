// Git side of role editing: one change to one file in the rules clone, committed and pushed, or not at all.
import { execFile } from "node:child_process";
import { mkdirSync, realpathSync, lstatSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { findGh, runGit } from "./rules-core";

const execFileAsync = promisify(execFile);
const LOCAL_MS = 10_000;
const REMOTE_MS = 30_000;
const TOKEN = "SPAWN_GATE_GH_TOKEN";

export type Repo = { clone: string; branch: string };
type Auth = { args: string[]; env: NodeJS.ProcessEnv };

const gitEnv = () => ({ ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" });
const run = (repo: Repo, args: string[], timeout = LOCAL_MS, env: NodeJS.ProcessEnv = gitEnv()) =>
  runGit(repo.clone, args, timeout, undefined, undefined, env);

async function must(repo: Repo, args: string[], what: string, timeout = LOCAL_MS, env?: NodeJS.ProcessEnv) {
  const result = await run(repo, args, timeout, env);
  if (result.code !== 0) throw new Error(`${what}: ${result.err || `git exit ${result.code}`}`);
  return result.out;
}

/** How fetch, ls-remote and push sign in. The token goes through the environment, never through a setting or the command line. */
async function authFor(account: string): Promise<Auth> {
  if (!account) return { args: [], env: gitEnv() };
  const gh = findGh();
  if (!gh) throw new Error("A Push account is set, but gh is not installed on the bb server.");
  const token = await execFileAsync(gh, ["auth", "token", "--user", account], { timeout: LOCAL_MS })
    .then(result => result.stdout.trim()).catch(() => "");
  if (!token) throw new Error(`gh has no token for the account ${account}. Run gh auth login on the bb server, or change Push account.`);
  const helper = `!f() { echo username=x-access-token; echo "password=$${TOKEN}"; }; f`;
  // The account signs in over HTTPS only, so a GitHub SSH origin is read and pushed as its HTTPS URL, for these calls.
  const https = ["git@github.com:", "ssh://git@github.com/"].flatMap(prefix => ["-c", `url.https://github.com/.insteadOf=${prefix}`]);
  return {
    args: [...https, "-c", "credential.helper=", "-c", "credential.https://github.com.helper=", "-c", `credential.https://github.com.helper=${helper}`],
    env: { ...gitEnv(), [TOKEN]: token },
  };
}

/** `file` as a pathspec that matches only itself: `[` or `*` in its name must not reach other files. Hooks see no change. */
const only = (file: string) => `:(literal)${file}`;

/** The content of `file` at `commit`, or null when the commit has no such file. */
export async function showAt(repo: Repo, commit: string, file: string): Promise<string | null> {
  const exists = await run(repo, ["cat-file", "-e", `${commit}:${file}`]);
  if (exists.code !== 0) return null;
  return must(repo, ["show", `${commit}:${file}`], `Cannot read ${file} at ${commit.slice(0, 7)}`);
}

/** The last 20 commits that left a text in `file`, newest first; one that removed it has none. */
export async function historyOf(repo: Repo, file: string) {
  const out = await must(repo, ["log", "-20", "--diff-filter=d", "--format=%H%x00%cI%x00%s", "--", only(file)], `Cannot read the history of ${file}`);
  return out.split("\n").filter(Boolean).map(line => {
    const [commit = "", date = "", subject = ""] = line.split("\0");
    return { commit, date, subject };
  });
}

/** True when the folder's HEAD already holds `commit`. */
export const hasCommit = async (repo: Repo, commit: string) => (await run(repo, ["merge-base", "--is-ancestor", commit, "HEAD"])).code === 0;

/** True when something is at `file` in the working tree, a broken link included. */
export function onDisk(repo: Repo, file: string) {
  try { lstatSync(resolve(repo.clone, file)); return true; } catch { return false; }
}

/** Refuses a path that a link, on it or above it, would take somewhere else. */
export function requireInside(repo: Repo, file: string) {
  let at = resolve(repo.clone, file);
  while (at !== dirname(at)) {
    try { lstatSync(at); break; } catch { at = dirname(at); }
  }
  const inside = relative(resolve(repo.clone), at);
  if (inside.startsWith("..") || realpathSync(at) !== resolve(realpathSync(repo.clone), inside)) {
    throw new Error(`${resolve(repo.clone, file)} is not a regular file inside the folder.`);
  }
}

/** Brings a clean clone on its branch to the remote tip and returns what is needed to commit and push. */
export async function prepare(repo: Repo, account: string) {
  const { clone, branch } = repo;
  const head = (await must(repo, ["rev-parse", "--symbolic-full-name", "HEAD"], `git failed in ${clone}`)).trim();
  if (head !== `refs/heads/${branch}`) throw new Error(`The clone ${clone} is not on the branch ${branch}.`);
  const changed = await must(repo, ["status", "--porcelain", "--untracked-files=no"], `git failed in ${clone}`);
  if (changed.trim()) throw new Error(`The clone ${clone} has uncommitted changes.`);
  const auth = await authFor(account);
  await must(repo, [...auth.args, "fetch", "-q", "origin", `refs/heads/${branch}`], `Cannot fetch origin/${branch}`, REMOTE_MS, auth.env);
  const tip = (await must(repo, ["rev-parse", "FETCH_HEAD"], `Cannot read origin/${branch}`)).trim();
  await must(repo, ["merge", "-q", "--ff-only", tip], `The clone ${clone} has diverged from origin/${branch}`);
  const before = (await must(repo, ["rev-parse", "HEAD"], `git failed in ${clone}`)).trim();
  if (before !== tip) throw new Error(`The clone ${clone} has commits that are not pushed to origin/${branch}.`);

  return {
    /**
     * Writes (or removes, with null) `file`, commits it alone and pushes. `earlier` is committed first and pushed with it.
     * A failure leaves the clone at the remote tip.
     */
    async apply(file: string, text: string | null, message: string, earlier?: { text: string; message: string }) {
      requireInside(repo, file);
      const path = resolve(clone, file);
      const tracked = await showAt(repo, "HEAD", file) !== null;
      if (!tracked && onDisk(repo, file)) throw new Error(`${path} is not tracked by Git.`);
      if (!tracked && text === null) return;
      /** The newest commit this write made. */
      let last = before;
      // `git commit` can fail after it moved HEAD (killed in a post-commit hook), so the commit itself is asked.
      const note = async (subject: string) => {
        const [commit = "", parent, found] = (await run(repo, ["log", "-1", "--format=%H%x00%P%x00%s"])).out.trim().split("\0");
        if (parent === last && found === subject) last = commit;
      };
      const commit = async (content: string | null, subject: string) => {
        if (content === null) unlinkSync(path);
        else { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); }
        await must(repo, ["add", "-A", "--", only(file)], `Cannot add ${file}`);
        if ((await run(repo, ["diff", "--cached", "--quiet", "--", only(file)])).code === 0) return;
        try { await must(repo, ["commit", "-q", "-m", subject, "--", only(file)], "Cannot commit", REMOTE_MS); }
        finally { await note(subject); }
      };
      /** Drops what is not committed, then this write's commits. */
      const restore = async () => {
        if (await showAt(repo, "HEAD", file) !== null) await must(repo, ["checkout", "-q", "HEAD", "--", only(file)], `Cannot restore ${path}`);
        else {
          await run(repo, ["reset", "-q", "HEAD", "--", only(file)]);
          if (onDisk(repo, file)) unlinkSync(path);
        }
        if (last !== before) await must(repo, ["reset", "-q", "--keep", before], `Cannot remove the unpushed commit in ${clone}`);
      };
      try {
        if (earlier) await commit(earlier.text, earlier.message);
        await commit(text, message);
        if (last === before) return;
        const push = await run(repo, [...auth.args, "push", "-q", "origin", `HEAD:refs/heads/${branch}`], REMOTE_MS, auth.env);
        if (push.code === 0) return;
        // A push can land and still report a failure: the remote decides.
        const remote = await run(repo, [...auth.args, "ls-remote", "origin", `refs/heads/${branch}`], REMOTE_MS, auth.env);
        if (remote.code === 0 && remote.out.split("\t")[0] === last) return;
        throw new Error(`Could not push to origin/${branch}: ${push.err || `git exit ${push.code}`}`);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        try { await restore(); }
        catch (undo) {
          throw new Error(`${reason} ${path} is left changed: ${undo instanceof Error ? undo.message : String(undo)}`);
        }
        throw new Error(reason);
      }
    },
  };
}
