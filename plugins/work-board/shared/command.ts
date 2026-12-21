import { spawn } from "node:child_process";

export const OUTPUT_LIMIT_BYTES = 1_000_000;
export const GIT_TIMEOUT_MS = 60_000;
export const KILL_GRACE_MS = 1000;

export interface CommandOptions {
  input?: string;
  separateStdout?: boolean;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  killGraceMs?: number;
}

/**
 * Runs one command and captures its UTF-8 stdout and stderr (at most 1 MB). On POSIX the command leads its own process group,
 * so a timeout or a shutdown ends its helpers too: SIGTERM, then SIGKILL, and the result waits for the exit.
 */
export async function command(cmd: string, args: string[], cwd: string, signal: AbortSignal, options: CommandOptions = {}): Promise<{ code: number; output: string; stdout?: string }> {
  const { timeoutMs = GIT_TIMEOUT_MS, env = process.env, killGraceMs = KILL_GRACE_MS } = options;
  const grouped = process.platform !== "win32";
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, detached: grouped, stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    let stdout = "", output = "", bytes = 0, failure: Error | undefined, timedOut = false, settled = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (grouped && child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch (error) {
        // The group is already gone (ESRCH), or only a zombie is left that macOS refuses to signal (EPERM).
        if (!["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    };
    const finish = (done: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearTimeout(escalation);
      signal.removeEventListener("abort", onAbort);
      done();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      failure ??= new Error(`${cmd} timed out`);
      killGroup("SIGTERM");
      escalation = setTimeout(() => killGroup("SIGKILL"), killGraceMs);
    }, timeoutMs);
    const onAbort = () => { failure ??= signal.reason instanceof Error ? signal.reason : new Error("aborted"); killGroup("SIGKILL"); };
    if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true });
    const collect = (chunk: string) => {
      if (failure) return;
      output += chunk; bytes += Buffer.byteLength(chunk);
      if (bytes > OUTPUT_LIMIT_BYTES) { failure = new Error(`${cmd} output exceeds 1 MB`); killGroup("SIGKILL"); }
    };
    if (options.separateStdout) {
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      const decode = (chunk?: Buffer) => {
        if (failure) return;
        try {
          const text = decoder.decode(chunk, { stream: chunk !== undefined });
          collect(text);
          if (!failure) stdout += text;
        } catch (cause) {
          failure = new Error("Validator stdout is not valid UTF-8", { cause });
          killGroup("SIGKILL");
        }
      };
      child.stdout!.on("data", decode);
      child.stdout!.on("end", () => decode());
    } else {
      child.stdout!.setEncoding("utf8").on("data", collect);
    }
    child.stderr!.setEncoding("utf8").on("data", collect);
    if (child.stdin && options.input !== undefined) {
      child.stdin.on("error", error => { failure ??= error; killGroup("SIGKILL"); });
      child.stdin.end(options.input, "utf8");
    }
    child.on("error", (error) => {
      failure ??= error;
      // A command that never started has no exit to wait for.
      if (!child.pid) finish(() => reject(failure));
    });
    child.on("close", async (code, sig) => {
      if (timedOut || failure) killGroup("SIGKILL"); // helpers that outlived the command
      finish(() => {
        if (code === null) failure ??= new Error(`${cmd} killed by ${sig}`);
        if (failure) reject(options.separateStdout ? Object.assign(failure, { output }) : failure);
        else resolve({ code: code!, output, ...(options.separateStdout ? { stdout } : {}) });
      });
    });
  });
}
