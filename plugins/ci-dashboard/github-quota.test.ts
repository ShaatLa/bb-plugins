import { createHash } from "node:crypto";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, test, vi } from "vitest";
import { createArtifactFetcher, createLogFetcher } from "./ci-jobs";
import { githubRequest } from "./metrics";
import { createGitHubQuota, quotaMigrations, type GitHubTraffic } from "./github-quota";

const start = Date.parse("2026-10-20T12:00:00Z");
const hour = 3_600_000;

function fixture() {
  const { bb, harness } = createFakePluginHost();
  const db = bb.storage.database();
  bb.storage.migrate(db, quotaMigrations);
  let now = start;
  const quota = () => createGitHubQuota(db, () => now);
  const headers = (remaining: number, limit = 5000, reset = start + 60_000) => new Response(null, { status: 304, headers: {
    "x-ratelimit-limit": String(limit), "x-ratelimit-remaining": String(remaining), "x-ratelimit-reset": String(reset / 1000),
  } });
  return { harness, db, quota, headers, advance: (ms: number) => { now += ms; } };
}

test("usage counts the rolling classes without writing and follows the effective capacity", async () => {
  const f = fixture();
  try {
    const quota = f.quota(), signal = new AbortController().signal;
    const send = (traffic: GitHubTraffic, limit: number) => quota.request("/repos/example/repo", "token", traffic, signal, async () => f.headers(limit - 1, limit, start + 2 * hour));
    await send("background", 5000);
    await send("live", 5000);
    await send("foreground", 5000);
    expect(quota.usage()).toMatchObject({ requestsLastHour: 3, byKind: { background: 1, live: 1, foreground: 1 }, backgroundCap: 550 });
    const before = f.db.prepare("SELECT COUNT(*) AS n FROM github_sends").get();
    expect(quota.usage().backgroundCap).toBe(quota.backgroundCapacity());
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM github_sends").get()).toEqual(before);
    await send("foreground", 60);
    expect(quota.usage()).toMatchObject({ requestsLastHour: 4, backgroundCap: 6 });
    expect(quota.usage().backgroundCap).toBe(quota.backgroundCapacity());
    f.advance(hour);
    await send("foreground", 20);
    const usage = quota.usage();
    expect(usage).toMatchObject({ requestsLastHour: 1, byKind: { background: 0, live: 0, foreground: 1 }, backgroundCap: 2 });
    expect(usage.backgroundCap).toBe(quota.backgroundCapacity());
    expect(Object.values(usage.byKind!).reduce((sum, n) => sum + n, 0)).toBe(usage.requestsLastHour);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("shares the rolling ceiling across repositories and credentials, retaining live headroom and history on reload", async () => {
  const f = fixture();
  try {
    let quota = f.quota();
    const send = (traffic: GitHubTraffic, token = "token-a", path = "/repos/acme/widgets") =>
      quota.request(path, token, traffic, new AbortController().signal, async () => f.headers(19, 20, start + hour));
    await send("background");
    await send("background", "token-b", "/search/issues");
    quota = f.quota();
    await expect(send("background")).rejects.toMatchObject({ pause: { reason: "live-headroom" } });
    await send("live");
    await send("live", "token-b", "/repos/acme/gadgets");
    await expect(send("live")).rejects.toMatchObject({ pause: { reason: "hourly-cap", until: start + hour } });
    await send("foreground");
    expect(quota.usage()).toMatchObject({ requestsLastHour: 5, lowestCoreRemaining: 19, byKind: { background: 2, live: 2, foreground: 1 }, backgroundCap: quota.backgroundCapacity() });
    f.advance(hour);
    expect(quota.usage()).toMatchObject({ requestsLastHour: 0, lowestCoreRemaining: null, backgroundPause: null, byKind: { background: 0, live: 0, foreground: 0 } });
    await send("background");
  } finally { await f.harness.lifecycle.dispose(); }
});

test("serializes the first core read and releases the reserve at reset without mixing search headers", async () => {
  const f = fixture();
  try {
    const quota = f.quota(), signal = new AbortController().signal;
    let respond!: (response: Response) => void;
    const first = quota.request("/repos/acme/widgets", "token", "background", signal, () => new Promise((resolve) => { respond = resolve; }));
    const fetchNext = vi.fn(async () => f.headers(4500));
    const next = quota.request("/repos/acme/gadgets", "token", "live", signal, fetchNext);
    expect(fetchNext).not.toHaveBeenCalled();
    const refused = expect(next).rejects.toMatchObject({ pause: { reason: "reserve", until: start + 60_000 } });
    respond(f.headers(1000));
    await first;
    await refused;
    await quota.request("/search/issues", "token", "foreground", signal, async () => f.headers(25, 30));
    expect(quota.usage()).toMatchObject({ requestsLastHour: 2, lowestCoreRemaining: 1000, backgroundPause: { reason: "reserve" } });
    f.advance(60_000);
    await quota.request("/repos/acme/gadgets", "token", "live", signal, fetchNext);
    expect(fetchNext).toHaveBeenCalledTimes(1);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("throttling blocks foreground sends until GitHub's retry time", async () => {
  const f = fixture();
  try {
    const quota = f.quota(), signal = new AbortController().signal;
    const fetch = vi.fn(async () => new Response(null, { status: 429, headers: { "retry-after": "120" } }));
    await quota.request("/repos/acme/widgets", "token", "background", signal, fetch);
    await expect(quota.request("/repos/acme/widgets", "token", "foreground", signal, fetch)).rejects.toThrow("GitHub rate limit reached");
    expect(quota.usage()).toMatchObject({ requestsLastHour: 1, backgroundPause: { reason: "github" } });
    f.advance(120_000);
    await quota.request("/repos/acme/widgets", "token", "foreground", signal, fetch);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("background traffic stops at 55% of the ceiling and live traffic gets the rest up to the shared cap", async () => {
  const f = fixture();
  try {
    const quota = f.quota(), signal = new AbortController().signal;
    const send = (traffic: GitHubTraffic) => quota.request("/repos/acme/widgets", "token", traffic, signal, async () => f.headers(4000, 5000, start + hour));
    for (let index = 0; index < 550; index++) await send("background");
    await expect(send("background")).rejects.toMatchObject({ pause: { reason: "live-headroom" } });
    for (let index = 0; index < 450; index++) await send("live");
    await expect(send("live")).rejects.toMatchObject({ pause: { reason: "hourly-cap" } });
  } finally { await f.harness.lifecycle.dispose(); }
});

test("aborting a request queued behind the first core probe does not send it", async () => {
  const f = fixture();
  try {
    const quota = f.quota(), probe = new AbortController(), waiter = new AbortController();
    let respond!: (response: Response) => void;
    const first = quota.request("/repos/acme/widgets", "token", "background", probe.signal, () => new Promise((resolve) => { respond = resolve; }));
    const fetch = vi.fn(async () => f.headers(4000));
    const waiting = quota.request("/repos/acme/gadgets", "token", "live", waiter.signal, fetch);
    waiter.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    respond(f.headers(4000));
    await first;
    expect(fetch).not.toHaveBeenCalled();
  } finally { await f.harness.lifecycle.dispose(); }
});

test("counts retries and download entry points but excludes signed storage hops", async () => {
  const f = fixture();
  vi.useFakeTimers();
  try {
    const quota = f.quota(), signal = new AbortController().signal;
    const fetch = vi.fn(async (url: string) => {
      if (url.includes("storage.example")) return new Response("result");
      if (url.endsWith("/logs") || url.endsWith("/zip")) return Response.redirect("https://storage.example/download");
      return Response.json({}, { status: fetch.mock.calls.length === 1 ? 503 : 200 });
    });
    vi.stubGlobal("fetch", fetch);
    const request = githubRequest("/repos/acme/widgets", "token", signal, undefined, undefined, { quota });
    await vi.runAllTimersAsync();
    await request;
    await expect(createLogFetcher("token", signal, quota)("/logs")).resolves.toBe("result");
    await expect(createArtifactFetcher("token", signal, quota)("/zip", 100)).resolves.toEqual(Buffer.from("result"));
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(quota.usage().requestsLastHour).toBe(4);
  } finally { vi.unstubAllGlobals(); vi.useRealTimers(); await f.harness.lifecycle.dispose(); }
});

test("slotsFreeAt reads the actual send times: n slots in a row free when enough of the oldest sends have left the hour, whatever their spacing", async () => {
  const f = fixture();
  try {
    // limit 100: a shared ceiling of 20 sends an hour, 11 of them for background work.
    const quota = f.quota(), signal = new AbortController().signal;
    const send = (traffic: GitHubTraffic) => quota.request("/repos/acme/widgets", "token", traffic, signal, async () => f.headers(90, 100, start + hour));
    await send("background");
    expect(quota.backgroundCapacity("token")).toBe(11);
    // Uneven release: one send at +0, five at +10 min, five at +40 min.
    const first = start;
    f.advance(10 * 60_000); for (let index = 0; index < 5; index++) await send("background");
    f.advance(30 * 60_000); for (let index = 0; index < 5; index++) await send("background");
    expect(quota.usage().backgroundPause).toMatchObject({ reason: "live-headroom" });
    // Eleven rows: one slot frees when the first leaves, four when the first and four of the second batch have, and so on.
    expect(quota.slotsFreeAt(1, "background", "token")).toBe(first + hour);
    expect(quota.slotsFreeAt(2, "background", "token")).toBe(first + 10 * 60_000 + hour);
    expect(quota.slotsFreeAt(4, "background", "token")).toBe(first + 10 * 60_000 + hour);
    expect(quota.slotsFreeAt(7, "background", "token")).toBe(first + 40 * 60_000 + hour);
    expect(quota.slotsFreeAt(12, "background", "token")).toBe(Infinity);
    // A unit that fits right now is free now; live traffic is limited by the whole ceiling only.
    f.advance(hour);
    expect(quota.slotsFreeAt(4, "background", "token")).toBe(start + 40 * 60_000 + hour);
    expect(quota.slotsFreeAt(2, "live", "token")).toBe(start + 40 * 60_000 + hour);
    f.advance(hour);
    expect(quota.slotsFreeAt(4, "background", "token")).toBe(start + 2 * hour + 40 * 60_000);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("slotsFreeAt waits for a GitHub throttle and for the reserve as well", async () => {
  const f = fixture();
  try {
    const quota = f.quota(), signal = new AbortController().signal;
    await expect(quota.request("/repos/acme/widgets", "token", "background", signal, async () => new Response(null, { status: 429, headers: { "retry-after": "600", "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "4000", "x-ratelimit-reset": String((start + hour) / 1000) } }))).resolves.toBeInstanceOf(Response);
    expect(quota.slotsFreeAt(4, "background", "token")).toBe(start + 600_000);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("admission reads counts and single send times, however many sends the hour holds", async () => {
  const f = fixture();
  try {
    const insert = f.db.prepare("INSERT INTO github_sends (sent, credential, traffic) VALUES (?, ?, 'background')"), credential = createHash("sha256").update("token").digest("hex");
    for (let index = 0; index < 600; index++) insert.run(start - 600_000 + index * 1000, credential);
    let rows = 0;
    const counted = { prepare(sql: string) {
      const statement = f.db.prepare(sql);
      return { run: (...args: unknown[]) => statement.run(...args),
        get: (...args: unknown[]) => { const row = statement.get(...args); if (row) rows++; return row; },
        all: (...args: unknown[]) => { const list = statement.all(...args); rows += list.length; return list; } };
    } };
    const quota = createGitHubQuota(counted as never, () => start);
    // 550 background sends fit, so the pause lifts when the 51st oldest leaves the hour.
    await expect(quota.request("/repos/example/repo", "token", "background", new AbortController().signal, async () => f.headers(1))).rejects
      .toMatchObject({ pause: { reason: "live-headroom", until: start - 600_000 + 50_000 + hour } });
    expect(rows).toBeLessThan(5);
    rows = 0;
    expect(quota.usage()).toMatchObject({ requestsLastHour: 600, backgroundCap: 550 });
    expect(rows).toBeLessThan(10);
  } finally { await f.harness.lifecycle.dispose(); }
});
