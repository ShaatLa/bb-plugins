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

  describe("optional 404s", () => {
    const notFound = () => new GithubError(404, "GitHub request failed (HTTP 404)");
    const throwing = (when: (base: string, head: string) => Error | undefined) => harness(async (base, head) => {
      const error = when(base, head);
      if (error) throw error;
      return status(base, head);
    });
    const head = sha(81);

    it("answers from the wait's own pair when a chain link is 404, and does not ask that link again until it expires", async () => {
      const time = { now: 0 };
      const ancestry = createAncestry(20_000, () => time.now);
      let broken = true;
      const h = throwing((base, other) => (broken && base === chain[10] && other === chain[11] ? notFound() : undefined));
      const link = `${chain[10]}>${chain[11]}`;
      expect(await ancestry.contains("o/r", chain, chain[10]!, head, h.ops)).toBe(true);
      expect(ancestry.unavailable()).toBe(1);
      // Another wait whose walk reaches the same link does not ask it again.
      expect(await ancestry.contains("o/r", chain, chain[11]!, sha(83), h.ops)).toBe(true);
      expect(h.calls.filter((call) => call === link)).toHaveLength(1);
      // It is no evidence either way: once the pair answers again after the pause, it proves the link like any other.
      broken = false;
      time.now += 31 * 60_000;
      expect(await ancestry.contains("o/r", chain, chain[11]!, sha(85), h.ops)).toBe(true);
      expect(h.calls.filter((call) => call === link)).toHaveLength(2);
      expect(ancestry.unavailable()).toBe(0);
    });

    it("falls back to the wait's own pair when a bisection probe is 404, for this wait and the next", async () => {
      const ancestry = createAncestry();
      const probe = `${sha(64)}>${head}`;
      const h = throwing((base, other) => (base === sha(64) && other === head ? notFound() : undefined));
      // Merge 82 is newer than the head: the answer comes from its own pair, "behind".
      expect(await ancestry.contains("o/r", chain, sha(82), head, h.ops)).toBe(false);
      expect(h.calls).toContain(`${sha(82)}>${head}`);
      expect(await ancestry.contains("o/r", chain, sha(84), head, h.ops)).toBe(false);
      expect(h.calls.filter((call) => call === probe)).toHaveLength(1);
      expect(ancestry.unavailable()).toBe(1);
    });

    it("never takes a 404 for ancestry, and never lets it stand in for the wait's own pair", async () => {
      const ancestry = createAncestry();
      // Every optional pair is unavailable; the head is a descendant of the merge and must read so from the own pair.
      const optionalOnly = throwing((base, other) => (base !== sha(30) && other === head ? notFound() : undefined));
      expect(await ancestry.contains("o/r", chain, sha(30), head, optionalOnly.ops)).toBe(true);
      expect(ancestry.size()).toBeLessThanOrEqual(63 + 1);
      // The own pair itself failing is that wait's failure, read again each time and never remembered.
      const own = throwing((base, other) => (base === sha(30) && other === head ? notFound() : undefined));
      for (const attempt of [1, 2]) {
        await expect(createAncestry().contains("o/r", [sha(1), sha(2)], sha(30), head, own.ops)).rejects.toMatchObject({ status: 404 });
        expect(own.calls.filter((call) => call === `${sha(30)}>${head}`)).toHaveLength(attempt);
      }
      const unreachable = throwing((base, other) => (other === head ? notFound() : undefined));
      // Every optional pair and the own pair are 404: the wait fails on its own pair, on every attempt.
      const failing = createAncestry();
      await expect(failing.contains("o/r", chain, sha(30), head, unreachable.ops)).rejects.toMatchObject({ status: 404 });
      await expect(failing.contains("o/r", chain, sha(30), head, unreachable.ops)).rejects.toMatchObject({ status: 404 });
      expect(unreachable.calls.filter((call) => call === `${sha(30)}>${head}`).length).toBeGreaterThanOrEqual(2);
      // A wait whose pair reads fine is untouched by the other's failure.
      expect(await ancestry.contains("o/r", chain, sha(30), head, harness().ops)).toBe(true);
    });

    it("remembers a bounded number of unavailable pairs", async () => {
      const ancestry = createAncestry();
      const short = [sha(2), sha(4), sha(6)];
      const probing = harness(async (base, other) => {
        if (Number.parseInt(other, 16) >= 1000 && base === sha(4)) throw notFound();
        return status(base, other);
      });
      for (let k = 0; k < 4200; k++) await ancestry.contains("o/r", short, sha(2), sha(1000 + k), probing.ops);
      expect(ancestry.unavailable()).toBeLessThanOrEqual(4096);
      expect(ancestry.unavailable()).toBeGreaterThan(4000);
    });

    it("lets quota deferral, abort and other failures through, and remembers none of them", async () => {
      const failures = [new GithubDeferred(Date.now() + 60_000, "quota reserve reached"), new DOMException("aborted", "AbortError"), new GithubError(502, "down"), new Error("network")];
      let remembered = 0;
      for (const failure of failures) {
        const ancestry = createAncestry();
        const link = throwing((base, other) => (base === chain[10] && other === chain[11] ? failure : undefined));
        await expect(ancestry.contains("o/r", chain, chain[10]!, head, link.ops)).rejects.toBe(failure);
        const probe = throwing((base, other) => (base === sha(64) && other === head ? failure : undefined));
        await expect(ancestry.contains("o/r", chain, sha(82), head, probe.ops)).rejects.toBe(failure);
        remembered += ancestry.unavailable();
      }
      expect(remembered).toBe(0);
    });
  });
});
