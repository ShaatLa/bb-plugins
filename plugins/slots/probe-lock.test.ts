import { afterEach, describe, expect, it, vi } from "vitest";
import { ProbeLock } from "./orphan-manager.js";
afterEach(() => vi.useRealTimers());
describe("per-host probe lock", () => {
  it("skips an expired first waiter and grants the next live waiter", async () => {
    let now = 0; const lock = new ProbeLock(() => now), release = lock.tryAcquire("host_a")!;
    const expired = lock.acquire("host_a", 20_000), live = lock.acquire("host_a", 45_000);
    now = 20_001; release();
    expect(await expired).toBeNull(); const next = await live; expect(next).not.toBeNull(); next!();
  });
  it("does not acquire an unlocked host when its budget has expired", async () => {
    const lock = new ProbeLock();
    expect(await lock.acquire("host_a", 0)).toBeNull();
  });
  it("preserves exclusion order and FIFO fairness", async () => {
    const lock = new ProbeLock(), release = lock.tryAcquire("host_a")!;
    expect(lock.tryAcquire("host_a")).toBeNull();
    const order: string[] = [];
    const sweep = lock.acquire("host_a", 45_000).then(r => { order.push("sweep"); return r!; });
    const refresh = lock.acquire("host_a", 20_000).then(r => { order.push("refresh"); return r!; });
    const other = lock.tryAcquire("host_b")!;
    release(); release(); const releaseSweep = await sweep;
    expect(order).toEqual(["sweep"]); releaseSweep(); const releaseRefresh = await refresh;
    expect(order).toEqual(["sweep", "refresh"]); releaseRefresh(); other();
  });
  it("bounds both manual and sweep waits and removes aborted waiters", async () => {
    vi.useFakeTimers(); const lock = new ProbeLock(), release = lock.tryAcquire("host_a")!;
    const controller = new AbortController(); const manual = lock.acquire("host_a", 20_000);
    const sweep = lock.acquire("host_a", 45_000); const aborted = lock.acquire("host_a", 45_000, controller.signal);
    controller.abort(); expect(await aborted).toBeNull();
    await vi.advanceTimersByTimeAsync(20_000); expect(await manual).toBeNull();
    await vi.advanceTimersByTimeAsync(25_000); expect(await sweep).toBeNull();
    release(); const next = lock.tryAcquire("host_a"); expect(next).not.toBeNull(); next!();
  });
  it("releases on error when held in a finally", async () => {
    const lock = new ProbeLock();
    await expect((async () => { const release = await lock.acquire("host_a", 20_000); try { throw new Error("probe failed"); } finally { release!(); } })()).rejects.toThrow("probe failed");
    const release = lock.tryAcquire("host_a"); expect(release).not.toBeNull(); release!();
  });
});
