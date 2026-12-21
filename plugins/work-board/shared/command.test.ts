import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { command } from "./command";
const signal = () => new AbortController().signal;

describe("command input", () => {
  const fixture = join(import.meta.dirname, "fixtures/command-input.mjs");
  const runFixture = (mode: string, input: string, timeoutMs = 5000) =>
    command(process.execPath, [fixture, mode], process.cwd(), signal(), { input, separateStdout: true, timeoutMs });
  it("captures stdout separately with stderr first and enforces their combined limit", async () => {
    const input = JSON.stringify({ text: "example" });
    expect(await runFixture("accept", input)).toEqual({
      code: 0, output: "validator diagnostic\n\n  verified example  \n", stdout: "\n  verified example  \n",
    });
    await expect(runFixture("overflow", input)).rejects.toThrow(/exceeds/);
  });
  it("handles closed and stalled stdin", async () => {
    const pending = "x".repeat(4_000_000);
    await expect(runFixture("exit-early", pending)).rejects.toThrow();
    await expect(runFixture("never-read", pending, 250)).rejects.toThrow(/timed out/);
  });
});

it.skipIf(process.platform === "win32")("terminates a process group on timeout", async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { vi } = await import("vitest");
  const dir = mkdtempSync(join(tmpdir(), "work-board-command-"));
  const pidFile = join(dir, "child.pid");
  const realSetTimeout = setTimeout;
  const sleep = (ms: number) => new Promise<void>(resolve => realSetTimeout(resolve, ms));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let pid = NaN, done = false;
  const running = command("/bin/sh", ["-c", 'sleep 300 & echo $! > child.pid; wait'], dir, signal(), { timeoutMs: 5000, killGraceMs: 200 });
  let failure: unknown;
  running.then(() => { done = true; }, error => { done = true; failure = error; });
  try {
    const deadline = Date.now() + 60_000;
    while (!(pid > 0)) {
      try { pid = Number(readFileSync(pidFile, "utf8").trim()); } catch { /* not written yet */ }
      if (failure) throw failure;
      if (Date.now() > deadline) throw new Error("child did not start");
      await sleep(20);
    }
    vi.advanceTimersByTime(5000);
    await expect(running).rejects.toThrow(/timed out/);
  } finally {
    const deadline = Date.now() + 30_000;
    while (!done && Date.now() < deadline) { vi.advanceTimersByTime(5000); await sleep(20); }
    await running.catch(() => undefined);
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH|kill/), { timeout: 30_000, interval: 20 });
});
