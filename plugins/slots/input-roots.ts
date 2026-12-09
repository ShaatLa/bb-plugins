import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, basename, join, resolve } from "node:path";

const secretPart = /secret|passw(or)?d|credential|api[-_]?key|private[-_]?key|(^|[^a-z])token([^a-z]|$)/;
const keyFile = /\.(pem|key|p12|pfx|keystore|jks)$/;
const real = (file: string) => { try { return realpathSync(file); } catch { return undefined; } };
const within = (inner: string, outer: string) => inner === outer || inner.startsWith(`${outer}/`);
const forms = (file: string) => [...new Set([file, real(file)].filter((f): f is string => !!f))];

/**
 * Why an operator-approved input folder is not a dedicated staging folder, or undefined when it is. The same rule is in `slots-run.sh`
 * (its `rootBad`), which applies it again on every run: a relative, shallow, hidden, secret-like, aliased, home, temporary,
 * BB-data, other-session or checkout folder is refused. The answer names the rule only, never the folder.
 */
export function inputRootProblem(item: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!isAbsolute(item) || resolve(item) !== item || /[\x00-\x1f\x7f]/.test(item) || item.split("/").length < 3) return "not an absolute, normalized folder below the top level";
  const actual = real(item);
  if (actual !== undefined && actual !== item) return "not the real path of the folder (a link or alias)";
  if (item.split("/").some(part => part && (part.startsWith(".") || keyFile.test(part.toLowerCase()) || secretPart.test(part.toLowerCase())))) return "a hidden or secret-like name";
  const home = env.HOME;
  for (const anchor of ["/tmp", "/var/tmp", "/var/folders", home, env.TMPDIR]) if (anchor && forms(anchor).some(f => within(f, item))) return "a home or temporary folder, or a parent of one";
  let sessions: string | undefined;
  if (env.BB_THREAD_STORAGE) { const storage = real(env.BB_THREAD_STORAGE); if (storage && basename(dirname(storage)) === "thread-storage") sessions = dirname(storage); }
  for (const anchor of [home && join(home, ".bb"), sessions]) if (anchor && forms(anchor).some(f => within(f, item) || within(item, f))) return "BB data or the folder of other sessions";
  for (let dir = item; ; dir = dirname(dir)) { if (existsSync(join(dir, ".git"))) return "a Git checkout"; if (dir === "/") break; }
  return undefined;
}
