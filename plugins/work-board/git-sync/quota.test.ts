import { describe, expect, it, vi } from "vitest";
import { createGithubClient, GithubDeferred } from "./github";
import { createQuotaGuard } from "./quota";

const headers = (remaining: number, reset: number, limit = 5000) => new Headers({ "x-ratelimit-limit": String(limit), "x-ratelimit-remaining": String(remaining), "x-ratelimit-reset": String(Math.floor(reset / 1000)) });
const clock = () => { const state = { now: 1_800_000_000_000 }; return { state, now: () => state.now }; };

describe("quota guard", () => {
  it("lets one background request probe an unknown quota and makes the others wait for its headers", async () => {
    const time = clock(), guard = createQuotaGuard(time.now);
    const probe = await guard.acquire("k", "background");
    expect(probe.ok).toBe(true);
    let second: Awaited<ReturnType<typeof guard.acquire>> | undefined;
    const waiting = guard.acquire("k", "background").then((value) => { second = value; });
    await Promise.resolve();
    expect(second).toBeUndefined();
    if (probe.ok) probe.done({ status: 200, headers: headers(4000, time.now() + 3_600_000) });
    await waiting;
    expect(second?.ok).toBe(true);
  });
  it("stops background sends at the reserve, counting requests still in flight, and never refuses a foreground one", async () => {
    const time = clock(), guard = createQuotaGuard(time.now);
    const first = await guard.acquire("k", "background");
    if (first.ok) first.done({ status: 200, headers: headers(1002, time.now() + 600_000) });
    const inflight = await guard.acquire("k", "background");
    expect(inflight.ok).toBe(true);
    // 1002 remaining with one in flight leaves 1001: still above the reserve of 1000, so another is sent; then it is not.
    const third = await guard.acquire("k", "background");
    expect(third.ok).toBe(true);
    const refused = await guard.acquire("k", "background");
    expect(refused).toMatchObject({ ok: false, until: time.now() + 600_000 });
    expect((await guard.acquire("k", "foreground")).ok).toBe(true);
    expect(guard.take()).toMatchObject({ deferred: 1, lowWater: 1002 });
  });
  it("uses 20% of a smaller quota as the reserve and reopens after the reset", async () => {
    const time = clock(), guard = createQuotaGuard(time.now);
    const probe = await guard.acquire("k", "background");
    if (probe.ok) probe.done({ status: 200, headers: headers(11, time.now() + 60_000, 60) });
    expect((await guard.acquire("k", "background")).ok).toBe(false);
    time.state.now += 61_000;
    // The window is over, so the quota is unknown again and one probe goes first.
    expect((await guard.acquire("k", "background")).ok).toBe(true);
  });
  it("allows more free conditional responses than the rolling cap and then admits a paid request", async () => {
    const time = clock(), guard = createQuotaGuard(time.now);
    const quota = headers(5000, time.now() + 7_200_000);
    for (let sent = 0; sent < 1_003; sent++) {
      const next = await guard.acquire("k", "background");
      expect(next.ok).toBe(true);
      if (next.ok) next.done({ status: 304, headers: quota }, true);
    }
    const next = await guard.acquire("k", "background");
    expect(next.ok).toBe(true);
    if (next.ok) next.done({ status: 200, headers: quota });
    expect(guard.take()).toMatchObject({ requests: { background: 1_004 }, debits: 1, deferred: 0 });
  });

  it("counts failed and unverified attempts exactly once and expires debits by dispatch time", async () => {
    const time = clock(), guard = createQuotaGuard(time.now);
    const quota = headers(10, time.now() + 7_200_000, 10);
    const probe = await guard.acquire("k", "background");
    if (probe.ok) probe.done({ status: 304, headers: quota }, true);
    const firstAt = time.now();
    const first = await guard.acquire("k", "background");
    time.state.now += 1_000;
    const second = await guard.acquire("k", "background");
    if (second.ok) second.done({ status: 304, headers: quota });
    if (first.ok) {
      first.done();
      first.done();
    }
    expect(await guard.acquire("k", "background")).toMatchObject({ ok: false, until: firstAt + 3_600_000, reason: "hourly background budget used" });
    const urgent = await guard.acquire("k", "foreground");
    expect(urgent.ok).toBe(true);
    if (urgent.ok) urgent.done({ status: 200, headers: quota });
    time.state.now = firstAt + 3_600_000;
    expect((await guard.acquire("k", "background")).ok).toBe(true);
    expect(guard.take()).toMatchObject({ debits: 3, deferred: 1 });
  });

  it("waits at a full reservation cap and releases capacity after a free 304", async () => {
    const time = clock(), guard = createQuotaGuard(time.now);
    const quota = headers(5, time.now() + 600_000, 5);
    const first = await guard.acquire("k", "background");
    if (first.ok) first.done({ status: 304, headers: quota }, true);
    const held = await guard.acquire("k", "background");
    const abort = new AbortController();
    const canceled = guard.acquire("k", "background", abort.signal);
    let admitted = false;
    const waiting = guard.acquire("k", "background").then((next) => { admitted = next.ok; return next; });
    await Promise.resolve();
    expect(admitted).toBe(false);
    abort.abort(new Error("stop waiting"));
    await expect(canceled).rejects.toThrow("stop waiting");
    if (held.ok) held.done({ status: 304, headers: quota }, true);
    const next = await waiting;
    expect(next.ok).toBe(true);
    const recheck = guard.acquire("k", "background");
    if (next.ok) next.done({ status: 304, headers: headers(1, time.now() + 600_000, 5) }, true);
    expect(await recheck).toMatchObject({ ok: false, reason: "quota reserve reached" });
    expect(guard.take()).toMatchObject({ requests: { background: 3 }, debits: 0, deferred: 1 });
  });

  it("probes cautiously again after a response without quota headers, and honors a block", async () => {
    const time = clock(), guard = createQuotaGuard(time.now);
    const probe = await guard.acquire("k", "background");
    if (probe.ok) probe.done({ status: 200, headers: new Headers() });
    expect(await guard.acquire("k", "background")).toMatchObject({ ok: false, until: time.now() + 60_000 });
    time.state.now += 60_001;
    const again = await guard.acquire("k", "background");
    expect(again.ok).toBe(true);
    if (again.ok) again.done({ status: 200, headers: headers(4000, time.now() + 600_000) });
    guard.block("k", time.now() + 120_000);
    expect(await guard.acquire("k", "background")).toMatchObject({ ok: false, until: time.now() + 120_000 });
  });
  it("counts attempts apart from debits and keeps credentials and resources apart", async () => {
    const time = clock(), guard = createQuotaGuard(time.now);
    const probe = await guard.acquire("one:core", "background");
    if (probe.ok) probe.done({ status: 304, headers: headers(5000, time.now() + 600_000) }, true);
    (await guard.acquire("one:core", "foreground") as { done: () => void }).done();
    expect((await guard.acquire("two:core", "background")).ok).toBe(true);
    expect(guard.take()).toMatchObject({ requests: { foreground: 1, background: 2 }, debits: 1 });
    expect(guard.take()).toMatchObject({ requests: { foreground: 0, background: 0 }, debits: 0, lowWater: null });
  });
});

describe("GitHub client admission", () => {
  const client = (fetcher: typeof fetch, priority: "background" | "foreground") => createGithubClient({ token: async () => "t", signal: new AbortController().signal, fetcher, priority });
  const ok = (remaining: number, extra: Record<string, string> = {}) => new Response("[]", { status: 200, headers: { ...Object.fromEntries(headers(remaining, Date.now() + 600_000)), ...extra } });

  const answer = (init: ResponseInit = {}) => new Response(JSON.stringify({ title: "T", body: null, head: { ref: "topic" } }), { status: 200, ...init });
  it("defers a background request without sending it once the quota is at the reserve", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => answer({ headers: headers(900, Date.now() + 600_000) }));
    const github = client(fetcher, "background");
    await github.referenceText("owner/repo", 1);
    await expect(github.referenceText("owner/repo", 2)).rejects.toBeInstanceOf(GithubDeferred);
    expect(fetcher).toHaveBeenCalledTimes(1);
    // The same quota still serves an explicit action.
    await github.withSignal(new AbortController().signal, "foreground").referenceText("owner/repo", 2);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("reads the headers of a conditional response and of a refusal, and defers background callers after it", async () => {
    let call = 0;
    const fetcher = vi.fn<typeof fetch>(async () => {
      call++;
      if (call === 1) return answer({ headers: { etag: '"v"', ...Object.fromEntries(headers(4000, Date.now() + 600_000)) } });
      if (call === 2) return new Response(null, { status: 304, headers: headers(1500, Date.now() + 600_000) });
      return new Response("denied", { status: 403, headers: headers(0, Date.now() + 600_000) });
    });
    const github = client(fetcher, "background");
    await github.referenceText("owner/repo", 1);
    await github.referenceText("owner/repo", 1);
    await expect(github.referenceText("owner/repo", 2)).rejects.toThrow("rate limit");
    await expect(github.referenceText("owner/repo", 3)).rejects.toBeInstanceOf(GithubDeferred);
    await expect(github.withSignal(new AbortController().signal, "foreground").referenceText("owner/repo", 3)).rejects.toThrow("rate limit");
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(github.quota.take()).toMatchObject({ requests: { background: 3, foreground: 0 }, debits: 2, lowWater: 0 });
  });
  it("counts a redirect hop as a request and ends a hung attempt with its signal", async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) => String(url).endsWith("/pulls/1") ? new Response(null, { status: 301, headers: { location: "https://api.github.com/repos/owner/repo/pulls/2", ...Object.fromEntries(headers(4000, Date.now() + 600_000)) } }) : answer({ headers: headers(3999, Date.now() + 600_000) }));
    const github = client(fetcher, "background");
    await github.referenceText("owner/repo", 1);
    expect(github.quota.take().requests.background).toBe(2);
    const hung = new AbortController();
    const stuck = createGithubClient({ token: async () => "t", signal: hung.signal, fetcher: () => new Promise<Response>(() => {}), priority: "background" });
    const pending = stuck.referenceText("owner/repo", 1);
    hung.abort();
    await expect(pending).rejects.toBeDefined();
    // The hung probe no longer holds the guard: a later request is not stuck behind it.
    const next = stuck.withSignal(new AbortController().signal, "background").referenceText("owner/repo", 1);
    await expect(Promise.race([next.catch((error: unknown) => error), new Promise((resolve) => setTimeout(() => resolve("stuck"), 200))])).resolves.not.toBe("stuck");
  });
});
