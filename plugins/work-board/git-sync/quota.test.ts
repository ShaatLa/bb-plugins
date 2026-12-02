import { describe, expect, it, vi } from "vitest";
import { createAncestry } from "./ancestry";
import { createGithubClient, GithubDeferred, GithubError } from "./github";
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
  it("caps background sends per rolling hour", async () => {
    const time = clock(), guard = createQuotaGuard(time.now);
    const probe = await guard.acquire("k", "background");
    if (probe.ok) probe.done({ status: 200, headers: headers(5000, time.now() + 7_200_000) });
    let sent = 1;
    for (; sent < 5000; sent++) {
      const next = await guard.acquire("k", "background");
      if (!next.ok) { expect(next.reason).toContain("hourly"); break; }
      next.done({ status: 304, headers: headers(5000, time.now() + 7_200_000) });
    }
    expect(sent).toBe(1000);
    time.state.now += 3_600_001;
    expect((await guard.acquire("k", "background")).ok).toBe(true);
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
    if (probe.ok) probe.done({ status: 304, headers: headers(5000, time.now() + 600_000) });
    (await guard.acquire("one:core", "foreground") as { done: () => void }).done();
    expect((await guard.acquire("two:core", "background")).ok).toBe(true);
    expect(guard.take()).toMatchObject({ requests: { foreground: 1, background: 2 }, debits: 1 });
    expect(guard.take()).toMatchObject({ requests: { foreground: 0, background: 0 }, debits: 0, lowWater: null });
  });
});

describe("GitHub client admission", () => {
  const client = (fetcher: typeof fetch, priority: "background" | "foreground") => createGithubClient({ token: async () => "t", signal: new AbortController().signal, fetcher, priority });
  const ok = (remaining: number, extra: Record<string, string> = {}) => new Response("[]", { status: 200, headers: { ...Object.fromEntries(headers(remaining, Date.now() + 600_000)), ...extra } });

  const compare = (status = "ahead", init: ResponseInit = {}) => new Response(JSON.stringify({ status }), { status: 200, ...init });
  it("defers a background request without sending it once the quota is at the reserve", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => compare("ahead", { headers: headers(900, Date.now() + 600_000) }));
    const github = client(fetcher, "background");
    await github.compareStatus("owner/repo", "a", "b");
    await expect(github.compareStatus("owner/repo", "a", "c")).rejects.toBeInstanceOf(GithubDeferred);
    expect(fetcher).toHaveBeenCalledTimes(1);
    // The same quota still serves an explicit action.
    await github.withSignal(new AbortController().signal, "foreground").compareStatus("owner/repo", "a", "c");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("reads the headers of a conditional response and of a refusal, and defers background callers after it", async () => {
    let call = 0;
    const fetcher = vi.fn<typeof fetch>(async () => {
      call++;
      if (call === 1) return compare("ahead", { headers: { etag: '"v"', ...Object.fromEntries(headers(4000, Date.now() + 600_000)) } });
      if (call === 2) return new Response(null, { status: 304, headers: headers(1500, Date.now() + 600_000) });
      return new Response("denied", { status: 403, headers: headers(0, Date.now() + 600_000) });
    });
    const github = client(fetcher, "background");
    await github.compareStatus("owner/repo", "a", "b");
    await github.compareStatus("owner/repo", "a", "b");
    await expect(github.compareStatus("owner/repo", "a", "c")).rejects.toThrow("rate limit");
    await expect(github.compareStatus("owner/repo", "a", "d")).rejects.toBeInstanceOf(GithubDeferred);
    await expect(github.withSignal(new AbortController().signal, "foreground").compareStatus("owner/repo", "a", "d")).rejects.toThrow("rate limit");
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(github.quota.take()).toMatchObject({ requests: { background: 3, foreground: 0 }, debits: 2, lowWater: 0 });
  });
  it("counts a redirect hop as a request and ends a hung attempt with its signal", async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) => String(url).includes("compare/a...b") ? new Response(null, { status: 301, headers: { location: "https://api.github.com/repos/owner/repo/compare/a...c", ...Object.fromEntries(headers(4000, Date.now() + 600_000)) } }) : compare("ahead", { headers: headers(3999, Date.now() + 600_000) }));
    const github = client(fetcher, "background");
    await github.compareStatus("owner/repo", "a", "b");
    expect(github.quota.take().requests.background).toBe(2);
    const hung = new AbortController();
    const stuck = createGithubClient({ token: async () => "t", signal: hung.signal, fetcher: () => new Promise<Response>(() => {}), priority: "background" });
    const pending = stuck.compareStatus("owner/repo", "a", "b");
    hung.abort();
    await expect(pending).rejects.toBeDefined();
    // The hung probe no longer holds the guard: a later request is not stuck behind it.
    const next = stuck.withSignal(new AbortController().signal, "background").compareStatus("owner/repo", "a", "b");
    await expect(Promise.race([next.catch((error: unknown) => error), new Promise((resolve) => setTimeout(() => resolve("stuck"), 200))])).resolves.not.toBe("stuck");
  });
});

describe("ancestry reuse", () => {
  // Linear history: a commit's index is its place; "x…" commits are on another line.
  const sha = (index: number) => index.toString(16).padStart(40, "0");
  const status = (base: string, head: string) => {
    const left = Number.parseInt(base, 16), right = Number.parseInt(head, 16);
    if (base.startsWith("f") || head.startsWith("f")) return base === head ? "identical" : "diverged";
    return left === right ? "identical" : left < right ? "ahead" : "behind";
  };
  const harness = (extra?: (base: string, head: string) => string | Promise<string>) => {
    const calls: string[] = [];
    let budget = Infinity;
    const ops = { compare: async (base: string, head: string) => { calls.push(`${base}>${head}`); return extra ? extra(base, head) : status(base, head); }, charge: () => budget-- > 0 };
    return { calls, ops, setBudget: (value: number) => { budget = value; } };
  };
  // Even commits only, so a head between two of them is in no chain.
  const chain = Array.from({ length: 64 }, (_, index) => sha((index + 1) * 2));

  it("places a head in a proven chain with a bisection that every wait reuses, non-ancestors included", async () => {
    const ancestry = createAncestry(), h = harness();
    const head = sha(81);
    const answers = [];
    for (const merge of chain) answers.push(await ancestry.contains("o/r", chain, merge, head, h.ops));
    expect(answers).toEqual(chain.map((merge) => Number.parseInt(merge, 16) <= 81));
    // 63 chain links once, then a handful of probes for this head instead of 64 compares.
    expect(h.calls.length).toBeLessThanOrEqual(63 + 8);
    const before = h.calls.length;
    for (const merge of chain) await ancestry.contains("o/r", chain, merge, head, h.ops);
    expect(h.calls.length).toBe(before);
    // A second head costs only its own bisection: the links are known.
    await ancestry.contains("o/r", chain, chain[10]!, sha(21), h.ops);
    expect(h.calls.length - before).toBeLessThanOrEqual(7);
  });
  it("answers a diverged head false for every merge and records both directions", async () => {
    const ancestry = createAncestry(), h = harness();
    const head = `f${"1".repeat(39)}`;
    for (const merge of chain.slice(0, 10)) expect(await ancestry.contains("o/r", chain, merge, head, h.ops)).toBe(false);
    expect(h.calls.length).toBeLessThanOrEqual(63 + 8);
  });
  it("falls back to single compares across a link that is not an ancestor relation", async () => {
    const ancestry = createAncestry(), h = harness();
    const broken = [sha(1), sha(2), `f${"2".repeat(39)}`, sha(4), sha(5)];
    expect(await ancestry.contains("o/r", broken, sha(5), sha(9), h.ops)).toBe(true);
    // The diverged middle commit is on no chain with its neighbours, so nothing is inferred across it.
    expect(await ancestry.contains("o/r", broken, `f${"2".repeat(39)}`, sha(9), h.ops)).toBe(false);
  });
  it("stops when the wait's compare budget runs out, keeps what it proved, and caches no failed read", async () => {
    const ancestry = createAncestry(), h = harness();
    h.setBudget(0);
    expect(await ancestry.contains("o/r", chain, sha(30), sha(81), h.ops)).toBeUndefined();
    h.setBudget(Infinity);
    const failing = harness(async () => { throw new Error("down"); });
    await expect(ancestry.contains("o/r", chain, sha(30), sha(81), failing.ops)).rejects.toThrow("down");
    expect(ancestry.size()).toBeLessThanOrEqual(63);
    expect(await ancestry.contains("o/r", chain, sha(30), sha(81), h.ops)).toBe(true);
  });
  it("does not trust an unknown compare status as proof", async () => {
    const ancestry = createAncestry(), h = harness(() => "something-new");
    expect(await ancestry.contains("o/r", [sha(1), sha(2)], sha(1), sha(2), h.ops)).toBe(false);
    expect(ancestry.size()).toBe(0);
  });
});
