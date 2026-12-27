import { mountDraftSettingsDisclosure } from "./settings-disclosure";
import { draftSettingLabels } from "./draft-deferrals";
// @vitest-environment jsdom
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { Metrics } from "./metrics";
import { summarizeCi } from "./ci-insights";
import { duration, when } from "./ci-cards";
import { timingDate } from "./ci-timing-format";

Element.prototype.scrollIntoView ??= () => {};
import { minimumDate, resolveRange } from "./date-range";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import serverPlugin from "./server";
import { inProgressIndex, niceTicks } from "./history-chart";
import { loadPluginApp, renderSlot as renderSdkSlot } from "@get-bb/plugin-sdk/testing/app";

const renderSlot: typeof renderSdkSlot = (registration, props, options) => renderSdkSlot(registration, props, {
  ...options, rpc: { timingLimit: () => ({ metric: "median", minutes: null, count: 0, value: null, since: null, notified: false }), signals: () => ({ repositories: [], actors: { owner_sre: "SRE", pr_author: "Author", lead: "Lead", manager: "Manager" } }), navigationBadge: () => ({ count: 0, critical: 0 }), ...options?.rpc },
});

/** Trend workflows (the shared filter reads them) matching the workflows of a CI summary. */
const trendsFor = (insights: ReturnType<typeof summarizeCi>) => ({ workflows: insights.workflows.map((row) => ({ id: row.id, name: row.name, total: row.total, successMs: row.timing.totalMs,
  events: (row.events ?? []).map(({ event, total }) => ({ event, total })) })) });
const app = await loadPluginApp(() => import("./app"));
const metric = { value: 12, detail: "Fixture metric", error: null, seriesError: null,
  series: Array.from({ length: 7 }, (_, index) => ({ date: `2026-10-${14 + index}T12:00:00.000Z`, value: index + 1 })),
};
const repo = { projectName: null, range: resolveRange(null, new Date("2026-10-20T12:00:00Z")), repository: "acme/widgets", updatedAt: "2026-10-20T12:00:00Z", deployments: metric, pullRequests: metric, ci: metric,
  ciOutcomes: { success: 12, failure: 2, cancelled: 5, skipped: 3 },
  pullRequestsCreated: { ...metric, value: 9 },
  commitActivity: { commits: 23, additions: 1234, deletions: 567, branch: "main", error: null },
  reviewQueue: { total: 1, error: null, items: [{ number: 17, title: "Needs review", createdAt: "2026-10-17T06:00:00Z", url: "https://github.com/acme/widgets/pull/17" }] },
  production: { error: null, deployment: { environment: "production", state: "success", ref: "v2", createdAt: "2026-10-20T10:00:00Z", updatedAt: "2026-10-20T11:00:00Z", url: "https://github.com/acme/widgets/actions/runs/1" } },
};
const data = { repositories: [repo], authSource: "gh", discoveryError: null };
afterEach(() => { vi.useRealTimers(); localStorage.clear(); });

test("CI cards show actionable failures, workflow breakdown and overall and individual timing", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const ciInsights = summarizeCi([1, 2, 3].map((id) => ({ id, workflow_id: 42, name: "Unit tests", head_branch: "main", event: "push", conclusion: "failure",
    created_at: `2026-10-20T0${id}:00:00Z`, run_started_at: `2026-10-20T0${id}:00:00Z`, updated_at: `2026-10-20T0${id}:02:00Z`,
  })).concat([{ id: 4, workflow_id: 43, name: "Slower workflow", head_branch: "main", event: "push", conclusion: "success",
    created_at: "2026-10-20T04:00:00Z", run_started_at: "2026-10-20T04:00:00Z", updated_at: "2026-10-20T04:05:00Z" }, { id: 5, workflow_id: 42, name: "Unit tests", head_branch: "main", event: "push", conclusion: "success",
    created_at: "2026-10-19T23:00:00Z", run_started_at: "2026-10-19T23:00:00Z", updated_at: "2026-10-19T23:02:00Z" }]), "main");
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [{ ...repo, ciInsights, ciOutcomes: { success: 2, failure: 3 } }] }) }, settings: {} });
  try {
    const attention = await slot.findByRole("region", { name: "CI health" });
    expect(slot.queryByRole("region", { name: "CI needs attention" })).toBeNull();
    expect(slot.getByText("— 3 failed · 25% passed")).toBeTruthy();
    const timings = slot.getByRole("region", { name: "CI run timings" });
    const order = [timings, attention, slot.getByRole("region", { name: "Repository activity in the last 7 days" }),
      slot.getByRole("combobox", { name: "First chart" }), slot.getByRole("region", { name: "PRs awaiting review" })];
    for (let index = 1; index < order.length; index++) expect(order[index - 1].compareDocumentPosition(order[index]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(timings.textContent).toContain("7m 0s");
    // Full timing coverage needs no caveat line.
    expect(timings.textContent).not.toContain("Timing available");
    expect(slot.getByRole("link", { name: /Unit tests · main · #5/ }).getAttribute("href")).toBe("https://github.com/acme/widgets/actions/runs/5");
    const workflows = slot.getByRole("list", { name: "Workflow timings" });
    expect(workflows.querySelector("li a")?.textContent).toBe("Slower workflow");
    const unit = workflows.querySelector('a[href$="/actions/workflows/42"]');
    expect(unit?.closest("li")?.textContent).toContain("Total 2m 0s");
    expect(unit?.closest("li")?.querySelector(".text-lg")?.textContent).toBe("2m 0s");
  } finally { slot.lifecycle.unmount(); }
});

test("timing summary separates CI from frequent short automation without refetching", async () => {
  const started = "2026-10-20T00:00:00Z";
  const ciInsights = summarizeCi([10, 14, 16, 1000, 1100].map((seconds, index) => ({
    id: index + 1, workflow_id: index < 3 ? 2 : 1, name: index < 3 ? "Docs check" : "CI",
    head_branch: "main", event: "push", conclusion: "success", created_at: started, run_started_at: started,
    updated_at: new Date(Date.parse(started) + seconds * 1000).toISOString(),
  })), "main");
  const metrics = vi.fn(() => ({ ...data, repositories: [{ ...repo, ciInsights, trends: trendsFor(ciInsights), ciOutcomes: { success: 5 } }] }));
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics }, settings: {} });
  try {
    const card = await slot.findByRole("region", { name: "CI run timings" });
    const median = () => within(card).getByText("Median", { selector: "dt" }).nextElementSibling?.textContent;
    expect(median()).toBe("17m 30s");
    const calls = metrics.mock.calls.length;
    const select = within(card).getByRole("combobox", { name: "Timing workflow" });
    fireEvent.change(select, { target: { value: "all" } });
    expect(median()).toBe("16s");
    expect(card.textContent).toContain("Short automation runs can dominate the combined median");
    fireEvent.change(select, { target: { value: "2" } });
    expect(median()).toBe("14s");
    expect(metrics.mock.calls.length).toBe(calls);
    fireEvent.click(slot.getByRole("button", { name: "Refresh" }));
    await act(async () => {});
    expect(median()).toBe("14s");
  } finally { slot.lifecycle.unmount(); }
});

test("chart expansion is reciprocal, restores the same charts and persists through a data refresh", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => data }, settings: {} });
  try {
    const ci = await slot.findByRole("figure", { name: "CI pass rate over time" });
    const deployments = slot.getByRole("figure", { name: "Deployment throughput" });
    const group = slot.getByRole("group", { name: "History charts" });
    fireEvent.click(slot.getByRole("button", { name: "Expand CI pass rate over time" }));
    expect(slot.getByRole("button", { name: "Restore CI pass rate over time" }).getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(slot.getByRole("button", { name: "Restore CI pass rate over time" }));
    expect(slot.queryByRole("figure", { name: "Deployment throughput" })).toBeNull();
    expect(deployments.closest("[inert]")?.getAttribute("aria-hidden")).toBe("true");
    expect(group.className).toContain("xl:grid-cols-[minmax(0,1fr)_minmax(0,0fr)]");
    expect(group.className).toContain("transition-[grid-template-columns,gap]");
    fireEvent.click(slot.getByRole("button", { name: "Refresh" }));
    await act(async () => {});
    expect(slot.getByRole("button", { name: "Restore CI pass rate over time" })).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Restore CI pass rate over time" }));
    expect(slot.getByRole("figure", { name: "Deployment throughput" })).toBe(deployments);
    expect(slot.getByRole("figure", { name: "CI pass rate over time" })).toBe(ci);
    fireEvent.click(slot.getByRole("button", { name: "Expand Deployment throughput" }));
    expect(slot.queryByRole("figure", { name: "CI pass rate over time" })).toBeNull();
    expect(group.className).toContain("xl:grid-cols-[minmax(0,0fr)_minmax(0,1fr)]");
    fireEvent.click(slot.getByRole("button", { name: "Restore Deployment throughput" }));
    expect(slot.getByRole("figure", { name: "CI pass rate over time" })).toBe(ci);
    expect(slot.getByRole("figure", { name: "Deployment throughput" })).toBe(deployments);
  } finally { slot.lifecycle.unmount(); }
});

test("progressive loading skeletons clear independently while ready cards and errors remain readable", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  let finish!: (value: typeof data) => void;
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => new Promise<typeof data>((resolve) => { finish = resolve; }) }, settings: {} });
  try {
    await act(async () => {});
    const empty = { value: null, detail: "Loading…", series: null, error: null, seriesError: null };
    const partial: Metrics & { projectName: null } = { ...repo, pending: ["ci", "deployments"], ci: empty, deployments: empty, ciOutcomes: null };
    const progress = (metrics: typeof partial, startedAt: number) => slot.behavior.emitRealtime("metrics-progress", { selection: JSON.stringify({ days: 7 }), startedAt, metrics });
    await progress(partial, 1);
    for (const name of ["Loading CI pass rate", "Loading Deploy frequency", "Loading CI timings", "Loading CI outcomes…", "Loading CI pass rate over time", "Loading Deployment throughput"]) {
      const skeleton = slot.getByRole("status", { name });
      expect(skeleton.getAttribute("aria-busy")).toBe("true");
      expect(skeleton.querySelector(".animate-pulse[aria-hidden=true]")?.classList.contains("motion-reduce:animate-none")).toBe(true);
    }
    expect(slot.getByRole("heading", { name: "Open pull requests" }).parentElement?.textContent).toContain("12");
    await progress({ ...partial, ci: metric, ciOutcomes: repo.ciOutcomes, pending: ["deployments"] }, 2);
    expect(slot.queryByRole("status", { name: "Loading CI pass rate" })).toBeNull();
    expect(slot.getByText("12.0%")).toBeTruthy();
    expect(slot.getByRole("status", { name: "Loading Deploy frequency" })).toBeTruthy();
    await progress({ ...partial, deployments: { ...empty, detail: "Unavailable", error: "GitHub returned 403. Check access." }, pending: ["ci"] }, 3);
    expect(slot.queryByRole("status", { name: "Loading Deploy frequency" })).toBeNull();
    expect(slot.getAllByText("GitHub returned 403. Check access.").length).toBeGreaterThan(0);
    await act(async () => { finish(data); });
    expect(slot.queryByRole("status", { name: /^Loading/ })).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test("slow refresh progress preserves cached cards, charts and timings instead of restoring skeletons", async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(repo.updatedAt));
  const isolated = await loadPluginApp(() => import("./app"));
  const ciInsights = summarizeCi([{ id: 1, workflow_id: 1, name: "CI", head_branch: "main", event: "push", conclusion: "success",
    created_at: "2026-10-20T00:00:00Z", run_started_at: "2026-10-20T00:00:00Z", updated_at: "2026-10-20T00:10:00Z" }], "main");
  const cached = { ...data, repositories: [{ ...repo, ciInsights }] };
  let finish!: (value: typeof cached) => void;
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => cached, metrics: () => new Promise<typeof cached>((resolve) => { finish = resolve; }) }, settings: {} });
  try {
    await act(async () => {});
    fireEvent.click(slot.getByRole("button", { name: "Refresh" }));
    await act(async () => {});
    const empty = { value: null, detail: "Loading…", series: null, error: null, seriesError: null };
    await slot.behavior.emitRealtime("metrics-progress", { selection: JSON.stringify({ days: 7 }), startedAt: 1, metrics: {
      ...repo, updatedAt: "2026-10-20T12:01:00Z", ci: empty, ciOutcomes: null, deployments: empty,
      pullRequests: { ...metric, value: 25 }, pending: ["ci", "deployments", "commitActivity"],
      commitActivity: { commits: null, additions: null, deletions: null, branch: null, error: null },
    } });
    await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
    expect(slot.queryByRole("status", { name: /^Loading/ })).toBeNull();
    expect(slot.getByText("12.0%")).toBeTruthy();
    expect(slot.getByText("12.0 / day")).toBeTruthy();
    expect(slot.getByRole("heading", { name: "Open pull requests" }).parentElement?.textContent).toContain("25");
    expect(slot.getByRole("region", { name: "CI run timings" }).textContent).toContain("10m 0s");
    expect(slot.getByRole("figure", { name: "CI pass rate over time" }).querySelector("button")).toBeTruthy();
    await act(async () => { finish({ ...cached, repositories: [{ ...cached.repositories[0], ci: { ...metric, value: 96 } }] }); });
    expect(slot.getByText("96.0%")).toBeTruthy();
    expect(slot.getByRole("button", { name: "Refresh" }).getAttribute("aria-busy")).toBe("false");
  } finally { slot.lifecycle.unmount(); }
});

test("progress renders ready cards before the full RPC and rejects older or other-range events", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  let finish!: (value: typeof data) => void;
  const metrics = vi.fn(() => new Promise<typeof data>((resolve) => { finish = resolve; }));
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics }, settings: {} });
  try {
    await act(async () => {});
    const ready = { ...repo, ci: { ...metric, value: 87 }, pending: ["commitActivity"] };
    await slot.behavior.emitRealtime("metrics-progress", { selection: JSON.stringify({ days: 7 }), startedAt: 2, metrics: ready });
    expect(slot.getByText("87.0%")).toBeTruthy();
    expect(slot.queryByText("Loading GitHub metrics…")).toBeNull();
    await slot.behavior.emitRealtime("metrics-progress", { selection: JSON.stringify({ days: 7 }), startedAt: 1, metrics: { ...ready, ci: { ...metric, value: 13 } } });
    await slot.behavior.emitRealtime("metrics-progress", { selection: JSON.stringify({ days: 90 }), startedAt: 3, metrics: { ...ready, ci: { ...metric, value: 14 } } });
    expect(slot.getByText("87.0%")).toBeTruthy();
    expect(slot.queryByText("13.0%")).toBeNull();
    expect(slot.queryByText("14.0%")).toBeNull();
    await act(async () => { finish(data); });
    expect(slot.getByText("12.0%")).toBeTruthy();
  } finally { slot.lifecycle.unmount(); }
});

test("a fresh local calculation stays visible while its missing PR count loads", async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(repo.updatedAt));
  const isolated = await loadPluginApp(() => import("./app"));
  const partial = { ...data, repositories: [{ ...repo, pending: ["pullRequestsCreated"], pullRequestsCreated: { ...metric, value: null, detail: "Loading created PR count…" } }] };
  let finish!: (value: typeof data) => void;
  const metrics = vi.fn(() => new Promise<typeof data>((resolve) => { finish = resolve; }));
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => partial, metrics }, settings: {} });
  try {
    await act(async () => {});
    expect(slot.getByText("12.0%")).toBeTruthy();
    expect(slot.getByRole("status", { name: "Loading PRs created" }).getAttribute("aria-busy")).toBe("true");
    expect(metrics).toHaveBeenCalledTimes(1);
    await act(async () => { finish(data); });
    expect(slot.queryByRole("status", { name: "Loading PRs created" })).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test("side-card details load only when expanded, reuse the response and allow retry", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const result = { checkedAt: repo.updatedAt, items: [{ id: 1, title: "Tests · broken build", createdAt: repo.updatedAt, state: "failure", url: "https://github.com/acme/widgets/actions/runs/1", compareUrl: null }] };
  const cardDetails = vi.fn().mockRejectedValueOnce(new Error("private error")).mockResolvedValue(result);
  let refreshed = false;
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => refreshed ? { ...data, repositories: [{ ...repo, updatedAt: "2026-10-20T13:00:00Z" }] } : data, cardDetails }, settings: {} });
  try {
    const summary = await slot.findByText("Latest failed runs");
    const details = summary.closest("details")!;
    expect(cardDetails).not.toHaveBeenCalled();
    details.open = true;
    fireEvent(details, new Event("toggle"));
    await act(async () => {});
    expect(cardDetails).toHaveBeenLastCalledWith({ kind: "ci", repository: repo.repository, since: repo.range.since, until: repo.range.until });
    expect(slot.getByRole("alert").textContent).not.toContain("private error");
    fireEvent.click(slot.getByRole("button", { name: "Retry details" }));
    expect((await slot.findByRole("link", { name: "Tests · broken build" })).getAttribute("href")).toBe(result.items[0].url);
    details.open = false;
    fireEvent(details, new Event("toggle"));
    details.open = true;
    fireEvent(details, new Event("toggle"));
    await act(async () => {});
    expect(cardDetails).toHaveBeenCalledTimes(2);
    const compareUrl = "https://github.com/acme/widgets/compare/old...new";
    cardDetails.mockResolvedValue({ ...result, items: [{ ...result.items[0], title: "main · abc1234", state: "success", compareUrl }] });
    const production = slot.getByText("Recent production deployments").closest("details")!;
    production.open = true;
    fireEvent(production, new Event("toggle"));
    expect((await slot.findByRole("link", { name: "Changes since previous deployment" })).getAttribute("href")).toBe(compareUrl);
    expect(cardDetails).toHaveBeenLastCalledWith({ kind: "production", repository: repo.repository, environment: "production" });
    refreshed = true; fireEvent.click(slot.getByRole("button", { name: "Refresh" })); await act(async () => {});
    expect(slot.getByText("Latest failed runs").closest("details")).toBe(details);
    expect(slot.getByText("Recent production deployments").closest("details")).toBe(production);
    expect(cardDetails).toHaveBeenCalledTimes(3);
  } finally { slot.lifecycle.unmount(); }
});

test("today shows six four-hour bars, clips current details and disables future hours", async () => {
  const restore = mockNativeDialog();
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-20T10:17:38Z"));
  const isolated = await loadPluginApp(() => import("./app"));
  const range = resolveRange({ days: 1 });
  const todayMetric = { ...metric, series: Array.from({ length: 6 }, (_, index) => ({
    date: new Date(Date.parse(range.since) + (index + 1) * range.bucketMs).toISOString(), value: index + 1,
  })) };
  const today = { ...data, repositories: [{ ...repo, range, updatedAt: range.until, deployments: todayMetric, ci: todayMetric }] };
  const interval = vi.fn().mockResolvedValue({ ...today.repositories[0], range: { ...range, label: "selected interval" } });
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => today, interval }, settings: {} });
  try {
    await act(async () => {});
    pickRange(slot, "1d");
    await act(async () => {});
    expect(slot.getByText("Today")).toBeTruthy();
    expect(slot.getByRole("region", { name: "Repository activity today" })).toBeTruthy();
    for (const title of ["Deployment throughput", "CI pass rate over time"]) {
      const bars = slot.getAllByRole("button", { name: new RegExp(`^${title} ·`) });
      expect(bars).toHaveLength(6);
      bars.forEach((bar, index) => {
        expect(bar.getAttribute("aria-label")).toContain(`${String(index * 4).padStart(2, "0")}:00`);
        expect(bar.hasAttribute("disabled")).toBe(index >= 3);
        if (index >= 3) expect(bar.getAttribute("aria-label")).toContain("· — ·");
      });
    }
    fireEvent.click(slot.getByRole("button", { name: /Deployment throughput · 08:00/ }));
    await act(async () => {});
    expect(interval).toHaveBeenLastCalledWith({ repository: repo.repository, since: "2026-10-20T08:00:00.000Z", until: range.until });
    fireEvent.click(slot.getByRole("button", { name: "Close" }));
    fireEvent.click(slot.getByRole("button", { name: /CI pass rate over time · 00:00/ }));
    await act(async () => {});
    expect(interval).toHaveBeenLastCalledWith({ repository: repo.repository, since: range.since, until: "2026-10-20T03:59:59.999Z" });
  } finally { slot.lifecycle.unmount(); restore(); }
});

test("a period opened or reopened shows the newer shared history, asking GitHub nothing", async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date"] });
  const T0 = Date.parse("2026-10-20T12:00:00Z"), minute = 60_000;
  const run = (id: number, at: number, conclusion: string) => ({ id, created_at: new Date(at).toISOString(), conclusion });
  const runs = [1, 2, 3, 4, 5].map((id) => run(id, T0 - 3 * 86_400_000, "success"));
  const fetched: string[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input);
    fetched.push(url.pathname);
    if (url.pathname.endsWith("/actions/runs")) {
      const [since, until] = url.searchParams.get("created")!.split("..").map(Date.parse) as [number, number];
      const found = runs.filter((item) => Date.parse(item.created_at) >= since && Date.parse(item.created_at) <= until);
      return Response.json({ total_count: found.length, workflow_runs: found });
    }
    if (url.pathname === "/graphql") return Response.json({ data: { repository: { defaultBranchRef: { name: "main", target: { oid: "head", history: { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } } });
    if (url.pathname === "/search/issues") return Response.json({ total_count: 0, incomplete_results: false, items: [] });
    return Response.json([]);
  });
  const { bb, harness } = createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: "acme/widgets", token: "private-token", importBbRepositories: false } });
  let slot: ReturnType<typeof renderSlot> | undefined;
  try {
    vi.setSystemTime(T0);
    await serverPlugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    // A wider collection two minutes later leaves the stored week behind the shared history.
    runs.push(run(6, T0 + minute / 2, "failure"), run(7, T0 + minute / 2, "failure"), run(8, T0 + minute / 2, "failure"), run(9, T0 + minute / 2, "failure"), run(10, T0 + minute / 2, "failure"));
    vi.setSystemTime(T0 + 2 * minute);
    await harness.behavior.callRpc("metrics", { days: 30 });
    fetched.length = 0;
    vi.setSystemTime(T0 + 3 * minute);
    const isolated = await loadPluginApp(() => import("./app"));
    const call = (method: string) => (input: unknown) => harness.behavior.callRpc(method, input ?? null);
    const metrics = vi.fn(call("metrics"));
    slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: call("snapshot"), metrics, githubUsage: call("githubUsage") }, settings: { repository: "acme/widgets", refreshSeconds: 300 } });
    await slot.findByText("50.0%");
    expect(metrics).not.toHaveBeenCalled();
    expect(fetched).toEqual([]);

    // The week is now held by the page. A two-week collection writes a later history; coming back shows it.
    runs.push(...[11, 12, 13, 14, 15, 16, 17, 18, 19, 20].map((id) => run(id, T0 + 3 * minute, "failure")));
    vi.setSystemTime(T0 + 5 * minute);
    await harness.behavior.callRpc("metrics", { days: 90 });
    pickRange(slot, "1d");
    await waitFor(() => expect(slot!.queryByText("50.0%")).toBeNull());
    pickRange(slot, "1w");
    await slot.findByText("25.0%");
    expect(metrics.mock.calls.filter(([input]) => (input as { days: number }).days === 7)).toEqual([]);
  } finally {
    slot?.lifecycle.unmount();
    await harness.lifecycle.dispose();
    vi.unstubAllGlobals();
  }
});

test("reopening a period keeps the held data over a placeholder for a repository with nothing stored", async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(repo.updatedAt));
  const isolated = await loadPluginApp(() => import("./app"));
  const placeholder = { ...repo, updatedAt: "2026-10-20T12:00:01Z", ci: { ...metric, value: null, detail: "No data yet" }, ciOutcomes: null, refresh: { state: "catching-up", reason: null, until: null, windows: null } };
  const metrics = vi.fn(async () => data);
  const snapshot = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(data).mockResolvedValue({ ...data, repositories: [placeholder] });
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot, metrics }, settings: {} });
  try {
    await act(async () => {});
    pickRange(slot, "1m");
    await act(async () => {});
    pickRange(slot, "1w");
    await act(async () => {});
    expect(snapshot).toHaveBeenCalledTimes(3);
    expect(slot.getByText("12.0%")).toBeTruthy();
    expect(metrics).toHaveBeenCalledTimes(1);
  } finally { slot.lifecycle.unmount(); }
});

test("a fresh snapshot from yesterday refreshes after UTC midnight", async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-21T00:00:05Z"));
  const isolated = await loadPluginApp(() => import("./app"));
  const yesterday = { ...data, repositories: [{ ...repo, range: resolveRange({ days: 1 }, new Date("2026-10-20T23:59:59Z")), updatedAt: "2026-10-20T23:59:59Z" }] };
  const metrics = vi.fn().mockResolvedValue(data);
  const snapshot = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(yesterday);
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot, metrics }, settings: { refreshSeconds: 300 } });
  try {
    await act(async () => {});
    pickRange(slot, "1d");
    await act(async () => {});
    expect(metrics).toHaveBeenLastCalledWith({ days: 1 });
    expect(metrics).toHaveBeenCalledTimes(2);
  } finally { slot.lifecycle.unmount(); }
});

test("sidebar page discovers repositories without manual configuration and shows the empty state", async () => {
  const metrics = vi.fn().mockResolvedValue({ ...data, repositories: [] });
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics }, settings: {} });
  try {
    expect(await slot.findByText(/No GitHub repositories found/)).toBeTruthy();
    expect(metrics).toHaveBeenCalledTimes(1);
  } finally { slot.lifecycle.unmount(); }
});

test("refreshes on interval, keeps stale data on failure, supports retry, and stops after unmount", async () => {
  vi.useFakeTimers();
  const metrics = vi.fn().mockResolvedValue(data);
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, {
    rpc: { snapshot: () => null, metrics }, settings: { repository: "acme/widgets", refreshSeconds: 30 },
  });
  try {
    await act(async () => {});
    expect(slot.getByText("12.0 / day")).toBeTruthy();
    expect(slot.getByText("12.0%")).toBeTruthy();
    expect(metrics).toHaveBeenCalledTimes(1);
    metrics.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(slot.getByRole("alert").textContent).toContain("out of date");
    expect(slot.getByText("12.0 / day")).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Refresh" }));
    await act(async () => {});
    expect(metrics).toHaveBeenCalledTimes(3);
    expect(slot.queryByRole("alert")).toBeNull();
  } finally { slot.lifecycle.unmount(); }
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(metrics).toHaveBeenCalledTimes(3);
});


const other = { ...repo, repository: "acme/other", projectName: "release platform", pullRequests: { ...metric, value: 7 } };
const two = { ...data, repositories: [repo, other] };
// Each selector test gets fresh module state: the known repository order lives at module level.
const freshApp = async () => { vi.resetModules(); return loadPluginApp(() => import("./app")); };
// Radix tabs activate on a primary-button mouse down.
const pickRange = (slot: ReturnType<typeof renderSlot>, name: string) => { fireEvent.mouseDown(slot.getByRole("tab", { name }), { button: 0 }); };
const pickRepository = async (slot: ReturnType<typeof renderSlot>, name: string) => { fireEvent.mouseDown(slot.getByRole("tab", { name }), { button: 0 }); };
const repositoryTabs = (slot: ReturnType<typeof renderSlot>) => within(slot.getByRole("tablist", { name: "Repository" })).getAllByRole("tab");
const selectedTab = (slot: ReturnType<typeof renderSlot>) => repositoryTabs(slot).find((tab) => tab.getAttribute("aria-selected") === "true")?.textContent;

test("shows one repository at a time and switches with the repository selector", async () => {
  const isolated = await freshApp();
  const openUrl = vi.fn(() => true);
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => two }, settings: {}, openUrl });
  try {
    expect(await slot.findByRole("region", { name: "acme/widgets" })).toBeTruthy();
    expect(slot.queryByRole("region", { name: "acme/other" })).toBeNull();
    expect(slot.queryByText("GitHub CLI authorization")).toBeNull();
    const repositoryLink = slot.getByRole("link", { name: "Widgets" });
    expect(repositoryLink.getAttribute("href")).toBe("https://github.com/acme/widgets");
    expect(repositoryLink.querySelector('[data-icon="ExternalLink"][aria-hidden="true"]')).not.toBeNull();
    fireEvent.click(repositoryLink);
    expect(openUrl).toHaveBeenLastCalledWith("https://github.com/acme/widgets");
    expect(slot.getAllByText("Last 7 days")).toHaveLength(1);
    expect(selectedTab(slot)).toBe("Widgets");
    expect(repositoryTabs(slot).map((tab) => tab.textContent)).toEqual(["Widgets", "Release platform"]);
    const range = () => within(slot.getByRole("tablist", { name: "Date range" })).getByRole("tab", { selected: true }).textContent;
    pickRange(slot, "1m");
    await pickRepository(slot, "Release platform");
    expect(await slot.findByRole("region", { name: "acme/other" })).toBeTruthy();
    expect(slot.queryByRole("region", { name: "acme/widgets" })).toBeNull();
    expect(slot.getByRole("heading", { name: "Release platform" })).toBeTruthy();
    expect(range()).toBe("1m");
    expect(localStorage.getItem("ci-dashboard:repository")).toBe("acme/other");
  } finally { slot.lifecycle.unmount(); }
});

test("keeps the chosen repository across navigation and visits, and falls back to the first", async () => {
  const isolated = await freshApp();
  const options = { rpc: { snapshot: () => null, metrics: () => two }, settings: {} };
  let slot = renderSlot(isolated.navPanels[0], { subPath: "" }, options);
  try {
    await slot.findByRole("region", { name: "acme/widgets" });
    await pickRepository(slot, "Release platform");
    await slot.findByRole("region", { name: "acme/other" });
  } finally { slot.lifecycle.unmount(); }
  // Sidebar navigation remounts the page in the same window.
  slot = renderSlot(isolated.navPanels[0], { subPath: "" }, options);
  try { expect(await slot.findByRole("region", { name: "acme/other" })).toBeTruthy(); } finally { slot.lifecycle.unmount(); }
  // Reopening loads the app afresh; the choice comes from storage.
  slot = renderSlot((await freshApp()).navPanels[0], { subPath: "" }, options);
  try { expect(await slot.findByRole("region", { name: "acme/other" })).toBeTruthy(); } finally { slot.lifecycle.unmount(); }
  localStorage.setItem("ci-dashboard:repository", "acme/removed");
  slot = renderSlot((await freshApp()).navPanels[0], { subPath: "" }, options);
  try { expect(await slot.findByRole("region", { name: "acme/widgets" })).toBeTruthy(); } finally { slot.lifecycle.unmount(); }
});

test("keeps the configured order and default while repositories stream in out of order", async () => {
  const isolated = await freshApp();
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => new Promise<typeof data>(() => {}) }, settings: {} });
  try {
    await act(async () => {});
    const order = ["acme/widgets", "acme/other"];
    await slot.behavior.emitRealtime("metrics-progress", { selection: JSON.stringify({ days: 7 }), startedAt: 1, order, metrics: other });
    expect(slot.queryByRole("region", { name: "acme/other" })).toBeNull();
    expect(slot.getByRole("status", { name: "Loading GitHub metrics…" })).toBeTruthy();
    expect(selectedTab(slot)).toBe("Widgets");
    expect(repositoryTabs(slot).map((tab) => tab.textContent)).toEqual(["Widgets", "Release platform"]);
    await slot.behavior.emitRealtime("metrics-progress", { selection: JSON.stringify({ days: 7 }), startedAt: 2, order, metrics: { ...repo, projectName: null } });
    expect(slot.getByRole("region", { name: "acme/widgets" })).toBeTruthy();
    expect(selectedTab(slot)).toBe("Widgets");
  } finally { slot.lifecycle.unmount(); }
});

test("shows no repository selector for a single repository", async () => {
  const slot = renderSlot((await freshApp()).navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => data }, settings: {} });
  try {
    expect(await slot.findByRole("region", { name: "acme/widgets" })).toBeTruthy();
    expect(slot.queryByRole("tablist", { name: "Repository" })).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test("registers only a sidebar page and renders accessible charts from real series", async () => {
  expect(app.homepageSections).toHaveLength(0);
  expect(app.navPanels[0]).toMatchObject({ title: "CI Dashboard", path: "dashboard", icon: "ci-dashboard/pipeline" });
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => data }, settings: {} });
  try {
    expect(await slot.findByRole("figure", { name: "Deployment throughput" })).toBeTruthy();
    expect(slot.getByRole("figure", { name: "CI pass rate over time" })).toBeTruthy();
    expect(slot.getByRole("group", { name: /Deployment throughput:.*13 Oct: 1/ })).toBeTruthy();
  } finally { slot.lifecycle.unmount(); }
});

test("unavailable history is explained without showing an invented chart", async () => {
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, {
    rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [{ ...repo, ci: { ...metric, series: null, seriesError: "History limit exceeded" } }] }) }, settings: {},
  });
  try {
    expect(await slot.findByText("History limit exceeded")).toBeTruthy();
    expect(slot.getAllByRole("group", { name: /Deployment throughput:|CI pass rate over time:/ })).toHaveLength(1);
    expect(slot.getByText("12.0%")).toBeTruthy();
  } finally { slot.lifecycle.unmount(); }
});


test("renders CI outcomes, review ages, and a linked production deployment", async () => {
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => data }, settings: {} });
  try {
    expect(await slot.findByRole("region", { name: "CI health" })).toBeTruthy();
    expect(slot.getByText("Cancelled")).toBeTruthy();
    expect(slot.getByRole("link", { name: "View deployment" }).querySelector('[data-icon="ExternalLink"][aria-hidden="true"]')).not.toBeNull();
    expect(slot.getByText("Skipped")).toBeTruthy();
    expect(slot.getByText("3d 6h open")).toBeTruthy();
    expect(slot.getByRole("link", { name: "#17 Needs review" }).getAttribute("href")).toBe("https://github.com/acme/widgets/pull/17");
    expect(slot.getByRole("link", { name: "View deployment" }).getAttribute("href")).toBe("https://github.com/acme/widgets/actions/runs/1");
    expect(slot.getByText("Created 2h ago")).toBeTruthy();
    expect(slot.getByText("No reviews yet · excludes drafts")).toBeTruthy();
    const reviewLink = new URL(slot.getByRole("link", { name: "View review queue" }).getAttribute("href")!);
    expect(reviewLink.searchParams.get("q")).toBe("is:pr is:open draft:false review:none");
  } finally { slot.lifecycle.unmount(); }
});

test("empty review and production sections do not claim data is unavailable", async () => {
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, {
    rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [{ ...repo, ciOutcomes: {}, reviewQueue: { total: 0, items: [], error: null }, production: { deployment: null, error: null } }] }) }, settings: {},
  });
  try {
    expect(await slot.findByText("No production deployment found.")).toBeTruthy();
    expect(slot.getByText("No unreviewed PRs.")).toBeTruthy();
    expect(slot.queryByRole("alert")).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});


test("renders created PRs, commits, and cumulative added and deleted lines", async () => {
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => data }, settings: {} });
  try {
    expect(await slot.findByRole("region", { name: "Repository activity in the last 7 days" })).toBeTruthy();
    for (const label of ["PRs created", "Commits", "Lines added", "Lines deleted", "+1,234", "−567", "main history"]) expect(slot.getByText(label)).toBeTruthy();
  } finally { slot.lifecycle.unmount(); }
});

test("missing commit authorization shows unavailable values while created PRs remain visible", async () => {
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, {
    rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [{ ...repo, commitActivity: { commits: null, additions: null, deletions: null, branch: null, error: "GitHub authorization is required" } }] }) }, settings: {},
  });
  try {
    expect(await slot.findByText("Commit activity: GitHub authorization is required")).toBeTruthy();
    expect(slot.getByText("PRs created")).toBeTruthy();
    expect(slot.queryByText("+0")).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});


test("pending interval and manual refreshes leave the same cards visible without a loading state", async () => {
  vi.resetModules();
  const isolatedApp = await loadPluginApp(() => import("./app"));
  vi.useFakeTimers();
  let finish!: (value: typeof data) => void;
  const pending = new Promise<typeof data>((resolve) => { finish = resolve; });
  const metrics = vi.fn().mockResolvedValueOnce(data).mockReturnValueOnce(pending).mockReturnValueOnce(pending);
  const slot = renderSlot(isolatedApp.navPanels[0], { subPath: "" }, {
    rpc: { snapshot: () => null, metrics }, settings: { repository: "acme/widgets", refreshSeconds: 30 },
  });
  try {
    await act(async () => {});
    const originalCards = slot.getByRole("region", { name: "acme/widgets" });
    const refreshButton = slot.getByRole("button", { name: "Refresh" });
    const refreshIcon = refreshButton.querySelector('[data-icon="ArrowReloadHorizontal"]');
    expect(refreshIcon).not.toBeNull();
    expect(refreshIcon?.classList.contains("animate-spin")).toBe(false);
    expect(refreshButton.textContent).toBe("");
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(metrics).toHaveBeenCalledTimes(2);
    expect(slot.getByRole("region", { name: "acme/widgets" })).toBe(originalCards);
    expect(slot.getByText("12.0 / day")).toBeTruthy();
    expect(slot.getByRole("button", { name: "Refresh" }).hasAttribute("disabled")).toBe(true);
    expect(slot.getByRole("button", { name: "Refresh" }).getAttribute("aria-busy")).toBe("true");
    expect(refreshButton.querySelector('[data-icon="ArrowReloadHorizontal"]')).toBe(refreshIcon);
    expect(refreshIcon?.classList.contains("animate-spin")).toBe(true);
    expect(refreshIcon?.classList.contains("motion-reduce:animate-none")).toBe(true);
    expect(slot.getByRole("button", { name: "Refresh" }).textContent?.trim()).toBe("");
    expect(slot.getByRole("region", { name: "GitHub CI metrics" }).getAttribute("aria-busy")).toBe("false");
    // The CI signals panel loads over its own RPC; only dashboard loading text matters here.
    expect(slot.queryAllByText(/Loading|Refreshing/).filter((node) => !/CI problems|failure causes/.test(node.textContent ?? ""))).toEqual([]);
    await act(async () => { finish(data); });
    expect(slot.getByRole("button", { name: "Refresh" }).getAttribute("aria-busy")).toBe("false");
    expect(refreshButton.querySelector('[data-icon="ArrowReloadHorizontal"]')).toBe(refreshIcon);
    expect(refreshIcon?.classList.contains("animate-spin")).toBe(false);
    expect(refreshButton.textContent).toBe("");
    fireEvent.click(slot.getByRole("button", { name: "Refresh" }));
    await act(async () => {});
    expect(metrics).toHaveBeenCalledTimes(3);
    expect(slot.getByRole("region", { name: "acme/widgets" })).toBe(originalCards);
  } finally { slot.lifecycle.unmount(); }
});

test("returning from the sidebar shows cached values immediately while retrying and keeps them on failure", async () => {
  vi.resetModules();
  const isolatedApp = await loadPluginApp(() => import("./app"));
  let reject!: (reason: Error) => void;
  const pending = new Promise<never>((_resolve, fail) => { reject = fail; });
  const metrics = vi.fn().mockResolvedValueOnce(data).mockReturnValueOnce(pending);
  const options = { rpc: { snapshot: () => null, metrics }, settings: { repository: "acme/widgets" } };
  const first = renderSlot(isolatedApp.navPanels[0], { subPath: "" }, options);
  await first.findByText("12.0 / day");
  first.lifecycle.unmount();
  const second = renderSlot(isolatedApp.navPanels[0], { subPath: "" }, options);
  try {
    expect(second.getByText("12.0 / day")).toBeTruthy();
    expect(second.getByRole("figure", { name: "Deployment throughput" })).toBeTruthy();
    // The CI signals panel loads over its own RPC; only dashboard loading text matters here.
    expect(second.queryAllByText(/Loading|Refreshing/).filter((node) => !/CI problems|failure causes/.test(node.textContent ?? ""))).toEqual([]);
    await act(async () => { reject(new Error("offline")); });
    expect(second.getByText("12.0 / day")).toBeTruthy();
    expect(second.getByRole("alert").textContent).toContain("out of date");
  } finally { second.lifecycle.unmount(); }
});

test("presets show the loading state instead of the previous range while updating and ignore superseded responses", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  let finishDay!: (value: unknown) => void;
  const metrics = vi.fn().mockResolvedValue(data);
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics }, settings: {} });
  try {
    await act(async () => {});
    expect(metrics).toHaveBeenLastCalledWith({ days: 7 });
    expect(slot.getByRole("region", { name: "Repository activity in the last 7 days" })).toBeTruthy();
    metrics.mockImplementationOnce(() => new Promise((resolve) => { finishDay = resolve; }));
    pickRange(slot, "1d");
    await act(async () => {});
    expect(metrics).toHaveBeenLastCalledWith({ days: 1 });
    expect(slot.queryByRole("region", { name: "Repository activity in the last 7 days" })).toBeNull();
    expect(slot.getByRole("status", { name: "Loading GitHub metrics…" })).toBeTruthy();
    expect(slot.getByRole("button", { name: "Refresh" }).getAttribute("aria-busy")).toBe("true");
    const threeDays = { ...data, repositories: [{ ...repo, range: resolveRange({ days: 3 }) }] };
    metrics.mockResolvedValue(threeDays);
    pickRange(slot, "3d");
    await act(async () => {});
    expect(metrics).toHaveBeenLastCalledWith({ days: 3 });
    expect(slot.getByRole("region", { name: "Repository activity in the last 3 days" })).toBeTruthy();
    await act(async () => { finishDay({ ...data, repositories: [{ ...repo, range: resolveRange({ days: 1 }) }] }); });
    expect(slot.queryByRole("region", { name: "Repository activity today" })).toBeNull();
    metrics.mockImplementation(() => new Promise(() => {}));
    pickRange(slot, "1d");
    expect(slot.getByRole("region", { name: "Repository activity today" })).toBeTruthy();
    pickRange(slot, "3d");
    expect(slot.getByRole("region", { name: "Repository activity in the last 3 days" })).toBeTruthy();
    slot.lifecycle.unmount();
    const reopened = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics }, settings: {} });
    try { expect(within(reopened.getByRole("tablist", { name: "Date range" })).getByRole("tab", { selected: true }).textContent).toBe("3d"); }
    finally { await act(async () => {}); reopened.lifecycle.unmount(); }
  } finally { slot.lifecycle.unmount(); }
});

test("custom dates apply explicitly and invalid dates keep the current results", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const metrics = vi.fn().mockResolvedValue(data);
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics }, settings: {} });
  try {
    await act(async () => {});
    pickRange(slot, "Custom");
    expect(slot.getByLabelText("From date").getAttribute("min")).toBe(minimumDate());
    fireEvent.change(slot.getByLabelText("From date"), { target: { value: "2024-10-20" } });
    fireEvent.click(slot.getByRole("button", { name: "Apply dates" }));
    expect(slot.getByRole("alert").textContent).toContain("past year");
    expect(metrics).toHaveBeenCalledTimes(1);
    fireEvent.change(slot.getByLabelText("From date"), { target: { value: "2026-10-10" } });
    fireEvent.change(slot.getByLabelText("Through date"), { target: { value: "2026-10-01" } });
    fireEvent.click(slot.getByRole("button", { name: "Apply dates" }));
    expect(slot.getByRole("alert").textContent).toContain("start on or before");
    expect(metrics).toHaveBeenCalledTimes(1);
    fireEvent.change(slot.getByLabelText("Through date"), { target: { value: "2026-10-12" } });
    fireEvent.click(slot.getByRole("button", { name: "Apply dates" }));
    await act(async () => {});
    expect(metrics).toHaveBeenLastCalledWith({ start: "2026-10-10", end: "2026-10-12" });
    expect(slot.queryByRole("alert")).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

// jsdom does not implement the native dialog lifecycle; browser verification covers focus and Escape.
function mockNativeDialog() {
  const showModal = HTMLDialogElement.prototype.showModal, close = HTMLDialogElement.prototype.close;
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  return () => { HTMLDialogElement.prototype.showModal = showModal; HTMLDialogElement.prototype.close = close; };
}

test("both charts open interval statistics, with non-overlapping boundaries and accessible dismissal", async () => {
  const restore = mockNativeDialog();
  const interval = vi.fn().mockResolvedValue({ ...repo, range: { ...repo.range, label: "selected interval" } });
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => data, interval }, settings: {} });
  try {
    const plot = await slot.findByRole("group", { name: /Deployment throughput:/ });
    const buttons = Array.from(plot.querySelectorAll("button"));
    fireEvent.click(buttons[0]);
    await act(async () => {});
    expect(interval).toHaveBeenLastCalledWith({ repository: "acme/widgets", since: repo.range.since, until: "2026-10-14T11:59:59.999Z" });
    const dialog = slot.getByRole("dialog", { name: "Interval statistics" });
    expect(dialog.textContent).toContain("Deployments");
    expect(dialog.textContent).not.toContain("acme/widgets");
    expect(dialog.textContent).toMatch(/13.*14 Oct 2026/);
    expect(dialog.textContent).toContain("CI outcomes");
    expect(dialog.textContent).toContain("+1,234");
    expect(dialog.textContent).toContain("−567");
    fireEvent.click(dialog.querySelector("button")!);
    expect(slot.queryByRole("dialog")).toBeNull();
    fireEvent.click(buttons[1]);
    await act(async () => {});
    expect(interval).toHaveBeenLastCalledWith({ repository: "acme/widgets", since: "2026-10-14T12:00:00.000Z", until: "2026-10-15T11:59:59.999Z" });
    fireEvent(slot.getByRole("dialog"), new Event("cancel", { cancelable: true }));
    expect(slot.queryByRole("dialog")).toBeNull();
    const ci = slot.getByRole("group", { name: /CI pass rate over time:/ });
    fireEvent.click(ci.querySelector("button:last-child")!);
    await act(async () => {});
    expect(interval).toHaveBeenLastCalledWith({ repository: "acme/widgets", since: "2026-10-19T12:00:00.000Z", until: "2026-10-20T12:00:00.000Z" });
  } finally { slot.lifecycle.unmount(); restore(); }
});

test("interval failure can be retried without hiding the dashboard, and empty bars remain clickable", async () => {
  const restore = mockNativeDialog();
  const interval = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ ...repo, commitActivity: { ...repo.commitActivity, commits: null, additions: null, deletions: null, error: "Commit history unavailable" } });
  const emptyMetric = { ...metric, series: metric.series.map((point) => ({ ...point, value: 0 })) };
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [{ ...repo, deployments: emptyMetric, ci: { ...emptyMetric, series: emptyMetric.series.map((point) => ({ ...point, value: null })) } }] }), interval }, settings: {} });
  try {
    const plot = await slot.findByRole("group", { name: /CI pass rate over time:/ });
    fireEvent.click(plot.querySelector("button")!);
    await act(async () => {});
    expect(slot.getByRole("dialog").textContent).toContain("Unable to load interval statistics");
    expect(slot.getByText("12.0 / day")).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Retry" }));
    await act(async () => {});
    expect(interval).toHaveBeenCalledTimes(2);
    expect(slot.getByRole("dialog").textContent).toContain("Commit history unavailable");
    expect(slot.getByText("12.0 / day")).toBeTruthy();
  } finally { slot.lifecycle.unmount(); restore(); }
});

test("popup tracks the visible viewport on zoom, resize, and pan, and removes its listeners", async () => {
  const restore = mockNativeDialog();
  const viewport = Object.assign(new EventTarget(), { width: 320, height: 480, offsetLeft: 20, offsetTop: 40 });
  vi.stubGlobal("visualViewport", viewport);
  const remove = vi.spyOn(viewport, "removeEventListener");
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => data, interval: () => new Promise(() => {}) }, settings: {} });
  try {
    const plot = await slot.findByRole("group", { name: /Deployment throughput:/ });
    fireEvent.click(plot.querySelector("button")!);
    const dialog = slot.getByRole("dialog") as HTMLDialogElement;
    const loading = slot.getByRole("status", { name: "Loading interval statistics" });
    expect(loading.getAttribute("aria-busy")).toBe("true");
    expect(loading.querySelector(".animate-pulse[aria-hidden=true]")).not.toBeNull();
    expect(dialog.style.maxWidth).toBe("288px");
    expect(dialog.style.maxHeight).toBe("448px");
    expect(dialog.style.left).toBe("180px");
    expect(dialog.style.top).toBe("280px");
    Object.assign(viewport, { width: 240, height: 360 });
    viewport.dispatchEvent(new Event("resize"));
    expect(dialog.style.maxWidth).toBe("208px");
    expect(dialog.style.maxHeight).toBe("328px");
    Object.assign(viewport, { offsetLeft: 80, offsetTop: 100 });
    viewport.dispatchEvent(new Event("scroll"));
    expect(dialog.style.left).toBe("200px");
    expect(dialog.style.top).toBe("280px");
    fireEvent(slot.getByRole("dialog"), new Event("cancel", { cancelable: true }));
    expect(remove).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(remove).toHaveBeenCalledWith("scroll", expect.any(Function));
  } finally { slot.lifecycle.unmount(); vi.unstubAllGlobals(); remove.mockRestore(); restore(); }
});

test("popup stays inside its dashboard pane beside a native browser and tracks split resizing", async () => {
  const restore = mockNativeDialog();
  vi.stubGlobal("visualViewport", Object.assign(new EventTarget(), { width: 1440, height: 900, offsetLeft: 0, offsetTop: 0 }));
  let resize!: ResizeObserverCallback;
  const observe = vi.fn(), disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { resize = callback; }
    observe = observe;
    disconnect = disconnect;
  });
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => data, interval: () => new Promise(() => {}) }, settings: {} });
  try {
    const plot = await slot.findByRole("group", { name: /Deployment throughput:/ });
    const container = plot.closest("[data-ci-dashboard-viewport]")!;
    const bounds = vi.spyOn(container, "getBoundingClientRect").mockReturnValue(new DOMRect(280, 40, 600, 800));
    fireEvent.click(plot.querySelector("button")!);
    const dialog = slot.getByRole("dialog") as HTMLDialogElement;
    expect(observe).toHaveBeenCalledWith(container);
    expect(dialog.style.left).toBe("580px");
    expect(dialog.style.maxWidth).toBe("568px");
    expect(dialog.style.top).toBe("440px");
    expect(dialog.style.maxHeight).toBe("768px");
    bounds.mockReturnValue(new DOMRect(280, 40, 400, 800));
    resize([], {} as ResizeObserver);
    expect(dialog.style.left).toBe("480px");
    expect(dialog.style.maxWidth).toBe("368px");
    fireEvent(slot.getByRole("dialog"), new Event("cancel", { cancelable: true }));
    expect(disconnect).toHaveBeenCalledOnce();
  } finally { slot.lifecycle.unmount(); vi.unstubAllGlobals(); restore(); }
});


test("shows an explicit status until the first GitHub metrics arrive", async () => {
  vi.resetModules();
  const isolatedApp = await loadPluginApp(() => import("./app"));
  let finish!: (value: typeof data) => void;
  const pending = new Promise<typeof data>((resolve) => { finish = resolve; });
  const slot = renderSlot(isolatedApp.navPanels[0], { subPath: "" }, {
    rpc: { snapshot: () => null, metrics: () => pending }, settings: { repository: "acme/widgets" },
  });
  try {
    expect((await slot.findByRole("status", { name: "Loading GitHub metrics…" })).querySelector(".animate-pulse[aria-hidden=true]")).not.toBeNull();
    await act(async () => { finish(data); });
    expect(slot.queryByText("Loading GitHub metrics…")).toBeNull();
    expect(slot.getByText("12.0 / day")).toBeTruthy();
  } finally { slot.lifecycle.unmount(); }
});


test("shows a server snapshot in a fresh window while GitHub is still pending", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  let reject!: (error: Error) => void;
  const metrics = vi.fn(() => new Promise<never>((_resolve, fail) => { reject = fail; }));
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, {
    rpc: { snapshot: () => data, metrics }, settings: { repository: "acme/widgets" },
  });
  try {
    await act(async () => {});
    expect(slot.getByText("12.0 / day")).toBeTruthy();
    expect(slot.queryByText("Loading GitHub metrics…")).toBeNull();
    expect(metrics).toHaveBeenCalledTimes(1);
    await act(async () => { reject(new Error("offline")); });
    expect(slot.getByText("12.0 / day")).toBeTruthy();
    expect(slot.getByRole("alert").textContent).toContain("out of date");
  } finally { slot.lifecycle.unmount(); }
});


test("production dispatch needs confirmation, supports cancel, and links the requested run", async () => {
  const deploymentData = { ...data, repositories: [{ ...repo, repository: "acme/widgets" }] };
  let finish!: (value: { url: string }) => void;
  const deployProduction = vi.fn(() => new Promise<{ url: string }>((resolve) => { finish = resolve; }));
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, {
    rpc: { snapshot: () => null, metrics: () => deploymentData, deployProduction }, settings: { repository: "acme/widgets", productionRepository: "acme/widgets", productionWorkflow: "deploy.yaml", productionRef: "release" },
  });
  try {
    const deploy = await slot.findByRole("button", { name: "Deploy to production" });
    fireEvent.click(deploy);
    expect(slot.getByRole("group", { name: "Confirm production deployment" }).textContent).toContain("acme/widgets from release");
    expect(deployProduction).not.toHaveBeenCalled();
    fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
    expect(slot.queryByRole("group", { name: "Confirm production deployment" })).toBeNull();
    expect(deployProduction).not.toHaveBeenCalled();
    fireEvent.click(deploy);
    fireEvent.click(slot.getByRole("button", { name: "Start deployment" }));
    await act(async () => {});
    expect(slot.getByRole("button", { name: "Requesting…" }).hasAttribute("disabled")).toBe(true);
    expect(deployProduction).toHaveBeenCalledTimes(1);
    await act(async () => { finish({ url: "https://github.com/acme/widgets/actions/runs/123" }); });
    expect(slot.getByText("Production workflow requested.")).toBeTruthy();
    expect(slot.getByRole("link", { name: "View workflow" }).getAttribute("href")).toContain("/actions/runs/123");
    expect(slot.queryByRole("button", { name: "Deploy to production" })).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test("the deploy action stays hidden until a repository and workflow are configured for this repository", async () => {
  for (const settings of [{ repository: "acme/widgets" }, { repository: "acme/widgets", productionRepository: "acme/widgets" }, { repository: "acme/widgets", productionRepository: "acme/other", productionWorkflow: "deploy.yaml" }] as Record<string, string>[]) {
    const slot = renderSlot(app.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [{ ...repo, repository: "acme/widgets" }] }), deployProduction: vi.fn() }, settings });
    try {
      await slot.findByText("Latest production deployment");
      expect(slot.queryByRole("button", { name: "Deploy to production" })).toBeNull();
    } finally { slot.lifecycle.unmount(); }
  }
});

test("unconfirmed production requests explain how to check status without exposing error content", async () => {
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, {
    rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [{ ...repo, repository: "acme/widgets" }] }), deployProduction: () => { throw new Error("private-token"); } },
    settings: { repository: "acme/widgets", productionRepository: "acme/widgets", productionWorkflow: "deploy.yaml" },
  });
  try {
    fireEvent.click(await slot.findByRole("button", { name: "Deploy to production" }));
    fireEvent.click(slot.getByRole("button", { name: "Start deployment" }));
    const alert = await slot.findByRole("alert");
    expect(alert.textContent).toContain("Check the production workflow");
    expect(alert.textContent).not.toContain("private-token");
    expect(slot.getByRole("button", { name: "Start deployment" }).hasAttribute("disabled")).toBe(false);
  } finally { slot.lifecycle.unmount(); }
});

test("an older persisted snapshot cannot restore a removed CI limit error over fresh cached history", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const legacyMessage = "CI history and outcome breakdown are unavailable above 1,000 runs in the selected range.";
  const legacy = { ...data, repositories: [{ ...repo, updatedAt: "2026-10-19T12:00:00Z", ci: { ...metric, series: null, seriesError: legacyMessage }, ciOutcomes: null }] };
  let finish!: (value: typeof data) => void;
  const metrics = vi.fn().mockResolvedValueOnce(data).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const options = { rpc: { snapshot: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(legacy), metrics }, settings: { repository: "acme/widgets" } };
  const first = renderSlot(isolated.navPanels[0], { subPath: "" }, options);
  await first.findByText("12.0 / day");
  first.lifecycle.unmount();
  const reopened = renderSlot(isolated.navPanels[0], { subPath: "" }, options);
  try {
    await act(async () => {});
    expect(reopened.queryAllByText(legacyMessage)).toHaveLength(0);
    expect(reopened.getByRole("group", { name: /CI pass rate over time:.*14 Oct/ })).toBeTruthy();
    await act(async () => { finish(data); });
  } finally { reopened.lifecycle.unmount(); }
});

test("switching back to a loaded range renders immediately and asks the local snapshot once more", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const month = { ...data, repositories: [{ ...repo, range: resolveRange({ days: 30 }), ci: { ...metric, value: 75 } }] };
  const metrics = vi.fn().mockResolvedValueOnce(data).mockResolvedValueOnce(month).mockImplementation(() => new Promise(() => {}));
  const snapshot = vi.fn(() => null);
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot, metrics }, settings: {} });
  try {
    await slot.findByRole("region", { name: "Repository activity in the last 7 days" });
    pickRange(slot, "1m");
    await slot.findByRole("region", { name: "Repository activity in the last 30 days" });
    expect(snapshot).toHaveBeenCalledTimes(2);
    pickRange(slot, "1w");
    expect(slot.getByRole("region", { name: "Repository activity in the last 7 days" })).toBeTruthy();
    expect(slot.getByText("12.0%")).toBeTruthy();
    await act(async () => {});
    pickRange(slot, "1m");
    expect(slot.getByRole("region", { name: "Repository activity in the last 30 days" })).toBeTruthy();
    expect(slot.getByText("75.0%")).toBeTruthy();
    await act(async () => {});
    expect(snapshot).toHaveBeenCalledTimes(4);
  } finally { slot.lifecycle.unmount(); }
});

test("the quota summary displays the reserve without making settings reloads foreground requests", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const metrics = vi.fn(async (_input: unknown) => data);
  const githubUsage = () => ({
    requestsLastHour: 123, lowestCoreRemaining: 987, backgroundPause: { reason: "reserve", until: "2026-10-20T13:00:00.000Z" },
    reserveUntil: "2026-10-20T13:00:00.000Z",
  });
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { metrics, githubUsage, snapshot: () => null }, settings: {} });
  try {
    expect(await slot.findByText(/GitHub requests in the last hour 123.*Lowest REST core remaining 987.*reserve paused/)).toBeTruthy();
    await waitFor(() => expect(metrics).toHaveBeenCalledTimes(1));
    await slot.behavior.emitRealtime("configuration-changed", {});
    await waitFor(() => expect(metrics).toHaveBeenCalledTimes(2));
    expect(metrics.mock.lastCall?.[0]).toEqual({ days: 7 });
    fireEvent.click(slot.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(metrics.mock.lastCall?.[0]).toEqual({ selection: { days: 7 }, force: true }));
  } finally { slot.lifecycle.unmount(); }
});

test("completed runs written into the stored view are read again without a GitHub collection", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const metrics = vi.fn(async (_input: unknown) => data);
  const snapshot = vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ ...data, repositories: [{ ...repo, ci: { ...metric, value: 37 } }] });
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { metrics, snapshot, githubUsage: () => ({ requestsLastHour: 0, lowestCoreRemaining: null, backgroundPause: null, reserveUntil: null }) }, settings: {} });
  try {
    expect(await slot.findByText("12.0%")).toBeTruthy();
    await slot.behavior.emitRealtime("history-changed", { repository: "acme/widgets" });
    expect(await slot.findByText("37.0%")).toBeTruthy();
    expect(metrics).toHaveBeenCalledTimes(1);
  } finally { slot.lifecycle.unmount(); }
});

test("fresh range snapshots skip GitHub collection until expiry while Refresh forces collection", async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-20T12:00:00Z"));
  const isolated = await loadPluginApp(() => import("./app"));
  const fresh = { ...data, repositories: [{ ...repo, updatedAt: new Date().toISOString() }] };
  const month = { ...fresh, repositories: [{ ...fresh.repositories[0], range: resolveRange({ days: 30 }), ci: { ...metric, value: 75 } }] };
  const metrics = vi.fn(async () => fresh);
  const snapshot = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(month);
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot, metrics }, settings: { refreshSeconds: 30 } });
  try {
    await act(async () => {});
    expect(metrics).toHaveBeenCalledTimes(1);
    pickRange(slot, "1m");
    await act(async () => {});
    expect(slot.getByText("75.0%")).toBeTruthy();
    expect(metrics).toHaveBeenCalledTimes(1);
    pickRange(slot, "1w");
    expect(slot.getByText("12.0%")).toBeTruthy();
    await act(async () => {});
    expect(snapshot).toHaveBeenCalledTimes(3);
    expect(metrics).toHaveBeenCalledTimes(1);
    fireEvent.click(slot.getByRole("button", { name: "Refresh" }));
    await act(async () => {});
    expect(metrics).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(metrics).toHaveBeenCalledTimes(3);
  } finally { slot.lifecycle.unmount(); }
});


test("a fresh page reads the GitHub usage once per open, and again after a collection", async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-20T12:00:00Z"));
  const isolated = await loadPluginApp(() => import("./app"));
  const fresh = { ...data, repositories: [{ ...repo, updatedAt: new Date().toISOString(), range: resolveRange({ days: 7 }) }] };
  const usage = (requestsLastHour: number) => ({ requestsLastHour, lowestCoreRemaining: null, backgroundPause: null, reserveUntil: null });
  let sent = 1, answerEarly: ((value: ReturnType<typeof usage>) => void) | undefined, failing = false;
  const githubUsage = vi.fn(async (): Promise<ReturnType<typeof usage>> => { if (failing) throw new Error("usage unavailable"); return usage(sent); });
  const metrics = vi.fn(async () => { sent += 1; return fresh; }), snapshot = vi.fn(async () => fresh);
  const open = async () => {
    const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot, metrics, githubUsage }, settings: { refreshSeconds: 300 } });
    await act(async () => {});
    return slot;
  };
  for (let visit = 0; visit < 2; visit++) (await open()).lifecycle.unmount();
  const slot = await open();
  try {
    expect([githubUsage.mock.calls.length, snapshot.mock.calls.length, metrics.mock.calls.length]).toEqual([3, 3, 0]);
    await act(async () => { await vi.advanceTimersByTimeAsync(300_000); });
    expect(metrics).toHaveBeenCalledTimes(1);
    expect(slot.getByText(/GitHub requests in the last hour 2/)).toBeTruthy();
    // The read made before a collection answers last: it does not replace the newer one.
    githubUsage.mockImplementationOnce(() => new Promise((resolve) => { answerEarly = resolve; }));
    fireEvent.click(slot.getByRole("button", { name: "Refresh" }));
    await act(async () => {});
    expect(slot.getByText(/GitHub requests in the last hour 3/)).toBeTruthy();
    await act(async () => { answerEarly!(usage(99)); });
    expect(slot.getByText(/GitHub requests in the last hour 3/)).toBeTruthy();
    failing = true;
    fireEvent.click(slot.getByRole("button", { name: "Refresh" }));
    await act(async () => {});
    expect(metrics).toHaveBeenCalledTimes(3);
    expect(slot.getByText("12.0%")).toBeTruthy();
  } finally { slot.lifecycle.unmount(); }
});

test("draft settings start collapsed, keep native inputs and clean up on navigation and unload", async () => {
  const host = document.createElement("div");
  function fields() {
    const form = document.createElement("div");
    for (const label of Object.values(draftSettingLabels)) {
      const row = document.createElement("div"), inner = document.createElement("div"), input = document.createElement("input");
      input.setAttribute("aria-label", label); inner.append(input); row.append(inner); form.append(row);
    }
    return form;
  }
  let form = fields(); host.append(form); document.body.append(host);
  const controller = new AbortController();
  const dispose = mountDraftSettingsDisclosure(controller.signal);
  try {
    const input = form.querySelector("input")!;
    const changed = vi.fn(); input.addEventListener("input", changed);
    let button = form.querySelector("button")!;
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(input.parentElement?.parentElement?.style.display).toBe("none");
    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(input.parentElement?.parentElement?.style.display).toBe("");
    fireEvent.input(input, { target: { value: "Renamed step" } });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(form.querySelector("input")).toBe(input);
    fireEvent.click(button);
    expect(input.parentElement?.parentElement?.style.display).toBe("none");
    const replacement = fields(); form.replaceWith(replacement); form = replacement;
    await act(async () => {});
    expect(host.querySelectorAll("button")).toHaveLength(1);
    button = form.querySelector("button")!;
    expect(button.getAttribute("aria-expanded")).toBe("false");
    controller.abort();
    expect(form.querySelector("button")).toBeNull();
    expect(form.querySelector("input")?.parentElement?.parentElement?.style.display).toBe("");
    expect(form.querySelector("input")?.parentElement?.parentElement?.style.borderInlineStart).toBe("");
  } finally { dispose(); host.remove(); }
});

// --- CI health card: problems with Investigate/Dismiss, everything else in one "Details" ---
const ago = (minutes: number) => new Date(Date.now() - minutes * 60000).toISOString();
const problem = (id: string, severity: "critical" | "warning", minutes: number, extra: Record<string, unknown> = {}) =>
  ({ id, severity, title: `Title ${id}`, what: `What ${id}.`, impact: "", where: { url: `https://github.com/acme/widgets/actions/runs/${id.length}` }, since: ago(minutes), handled: null, ...extra });
const jobSignal = (id: string, kind: string, severity: string, minutes: number, where: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ id, kind, severity, title: `server ${id}`, what: `what ${id}`, impact: "", where, since: ago(minutes), until: null, actor: "owner_sre", open: true, ...extra });
const jobRepo = (extra: Record<string, unknown> = {}) => ({
  repository: "acme/widgets", updatedAt: ago(1), error: null, projectId: "proj-1", live: { pools: [
    { pool: "idle-pool", queued: 0, inProgress: 0, oldestQueuedAt: null, lastStartedAt: null, queuedRunIds: [] },
    { pool: "self-hosted", queued: 0, inProgress: 12, oldestQueuedAt: null, lastStartedAt: null, queuedRunIds: [] },
    { pool: "stuck-pool", queued: 3, inProgress: 0, oldestQueuedAt: ago(30), lastStartedAt: null, queuedRunIds: [1] }], truncated: false, polledAt: null },
  problems: [
    problem("pool_stall:stuck-pool", "critical", 5, { title: "Runner pool stalled: stuck-pool", what: "3 jobs wait for a runner." }),
    problem("runner_loss:90", "warning", 12.5, { title: "Runner lost on main: Integration tests", what: "The runner stopped mid-job.", where: { url: "https://github.com/acme/widgets/actions/runs/9/job/90" } }),
  ],
  signals: [
    jobSignal("runner_loss:90", "runner_loss", "warning", 12.5, { jobName: "Integration tests", branch: "main", url: "https://github.com/acme/widgets/actions/runs/9/job/90" }),
    jobSignal("pool_stall:stuck-pool", "pool_stall", "critical", 5, { pool: "stuck-pool" }),
    jobSignal("flake:1", "flake", "info", 30, { jobName: "Unit tests" }),
    jobSignal("old", "runner_loss", "warning", 120, { jobName: "Lint", branch: "main" }, { open: false, until: ago(60) }),
  ],
  window: { since: "2026-10-16T12:00:00.000Z", until: "2026-10-30T12:00:00.000Z" },
  failureCounts: { runner_loss: 2, flake: 1, transient: 3, real: 4, timeout: 1, superseded: 5, manual_cancel: 6, collateral_cancel: 7, consequence: 8, unknown: 0 },
  runnerLosses: { byPool: { "self-hosted": { count: 2, runnerMs: 51 * 60000 } }, byJob: { "Integration tests": { count: 2, runnerMs: 51 * 60000 } }, byDay: {} },
  massCancels: [{ since: "2026-10-19T12:00:00.000Z", until: "2026-10-19T12:01:00.000Z", runners: ["r1", "r2", "r3"], runIds: [1, 2], jobs: 3 }],
  failures: [], reruns: [{ runId: 7, workflowName: "CI", headSha: "a", headBranch: "feature", attempts: 2, outcomes: ["failure", "success"], finalConclusion: "success", repeatedRunnerMs: 4 * 60000, url: "https://github.com/acme/widgets/actions/runs/7" }],
  backfill: { remaining: 0, failed: 0, pausedUntil: null, coveredSince: "2026-10-16T12:00:00.000Z" },
  ...extra,
});
const actors = { owner_sre: "Runner owner / SRE", pr_author: "Author", lead: "Lead", manager: "Manager" };
const failingMain = () => summarizeCi([1, 2, 3].map((id) => ({ id, workflow_id: 42, name: "Unit tests", head_branch: "main", event: "push", conclusion: "failure",
  created_at: `2026-10-20T0${id}:00:00Z`, run_started_at: `2026-10-20T0${id}:00:00Z`, updated_at: `2026-10-20T0${id}:02:00Z` })), "main");
type Extra = { rpc?: Record<string, unknown>; sdk?: Record<string, unknown> };
const healthSlot = (signals: (input: unknown) => unknown, ciInsights: unknown = failingMain(), panels = app.navPanels, extra: Extra = {}) => renderSlot(panels[0], { subPath: "" }, {
  rpc: { snapshot: () => null, signals, metrics: () => ({ ...data, repositories: [{ ...repo, ciInsights, ciOutcomes: { success: 2, failure: 3 } }] }), ...extra.rpc }, settings: {},
  sdk: { ...extra.sdk, threads: { get: async () => ({ title: null }), ...(extra.sdk?.threads as object) } } as never });
// The panel module remembers the last signals answer per repository, so tests that assert a first render start from a fresh module.
const freshPanels = async () => { vi.resetModules(); return (await loadPluginApp(() => import("./app"))).navPanels; };
const withProblems = (problems: unknown[], extra: Record<string, unknown> = {}) => () => ({ repositories: [jobRepo({ problems, ...extra })], actors });
const problemRows = (card: HTMLElement) => Array.from(within(card).getByRole("list", { name: "Problems" }).querySelectorAll<HTMLElement>(":scope > li"));
const threads = [{ id: "thr_a", title: "Fix flaky tests", status: "idle", deletedAt: null, archivedAt: null, visibility: "visible" }, { id: "thr_b", title: "Runner migration", status: "running", deletedAt: null, archivedAt: null, visibility: "visible" }];

test("the header says All good, or counts the problems that need attention and turns red when one is critical", async () => {
  vi.resetModules();
  const states: [unknown[], string, boolean][] = [[[], "All good", false], [[problem("a", "warning", 5)], "1 problem needs attention", false],
    [[problem("a", "warning", 5), problem("b", "critical", 6), problem("c", "critical", 7, { handled: { state: "dismissed", at: ago(1) } })], "2 problems need attention", true]];
  for (const [problems, text, critical] of states) {
    const slot = healthSlot(withProblems(problems), failingMain(), (await loadPluginApp(() => import("./app"))).navPanels);
    try {
      const card = await slot.findByRole("region", { name: "CI health" });
      const header = await within(card).findByText(text);
      expect(header.className).toContain(critical ? "text-destructive-text" : text === "All good" ? "text-muted-foreground" : "font-medium");
      expect(header.className.includes("text-destructive-text")).toBe(critical);
    } finally { slot.lifecycle.unmount(); }
  }
});

test("unhandled problems are listed with severity, plain title, age and one sentence, at most five until Show all; investigating ones sit under Handled", async () => {
  const problems = [problem("investigating", "critical", 1, { handled: { state: "investigating", threadId: "thr_a", at: ago(1) } }),
    ...["p1", "p2", "p3", "p4", "p5", "p6"].map((id, index) => problem(id, index === 0 ? "critical" : "warning", 10 + index))];
  const slot = healthSlot(withProblems(problems), failingMain(), app.navPanels, { sdk: { threads: { get: async () => ({ title: "Fix flaky tests" }) } } });
  try {
    const card = await slot.findByRole("region", { name: "CI health" });
    await within(card).findByText("6 problems need attention");
    expect(problemRows(card).map((row) => row.querySelector("a")?.textContent)).toEqual(["Title p1", "Title p2", "Title p3", "Title p4", "Title p5"]);
    const first = problemRows(card)[0];
    expect(first.querySelector("p")?.textContent).toMatch(/^Critical Title p1 · 10 min ago$/);
    expect(first.querySelectorAll("p")[1].textContent).toBe("What p1.");
    expect(first.querySelector("a")?.getAttribute("href")).toBe("https://github.com/acme/widgets/actions/runs/2");
    expect(problemRows(card)[1].querySelector("p")?.textContent).toMatch(/^Warning Title p2/);
    fireEvent.click(within(card).getByRole("button", { name: "Show all 6" }));
    expect(problemRows(card).map((row) => row.querySelector("a")?.textContent)).toEqual(["Title p1", "Title p2", "Title p3", "Title p4", "Title p5", "Title p6"]);
    const handled = within(card).getByText("Handled · 1").closest("details")!;
    expect(handled.open).toBe(false);
    expect(within(handled).getByRole("list", { name: "Handled problems" }).textContent).toContain("Title investigating");
    expect(within(card).getByRole("button", { name: "Show fewer" }).getAttribute("aria-expanded")).toBe("true");
  } finally { slot.lifecycle.unmount(); }
});

test("Investigate opens a menu: New session starts a session through the RPC and refreshes the list", async () => {
  const investigate = vi.fn(async () => ({ threadId: "thr_new" }));
  const signals = vi.fn(withProblems([problem("a", "critical", 5)]));
  const slot = healthSlot(signals, failingMain(), app.navPanels, { rpc: { investigate } });
  try {
    const card = await slot.findByRole("region", { name: "CI health" });
    const trigger = await within(card).findByRole("button", { name: "Investigate: Title a" });
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    const menu = within(card).getByRole("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["New session", "Existing session…"]);
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "New session" }));
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "Existing session…" }));
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(within(card).queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    const calls = signals.mock.calls.length;
    fireEvent.click(within(card).getByRole("menuitem", { name: "New session" }));
    await vi.waitFor(() => expect(investigate).toHaveBeenCalledWith({ repository: "acme/widgets", id: "a" }));
    await vi.waitFor(() => expect(signals.mock.calls.length).toBeGreaterThan(calls));
    expect(within(card).queryByRole("menu")).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test("without a linked BB project New session is disabled with a hint, and a failed action is reported", async () => {
  const investigate = vi.fn(async () => { throw new Error("The session could not be started."); });
  const slot = healthSlot(withProblems([problem("a", "critical", 5)], { projectId: null }), failingMain(), app.navPanels, { rpc: { investigate } });
  try {
    const card = await slot.findByRole("region", { name: "CI health" });
    fireEvent.click(await within(card).findByRole("button", { name: "Investigate: Title a" }));
    const item = within(card).getByRole("menuitem", { name: "New session" }) as HTMLButtonElement;
    expect(item.disabled).toBe(true);
    expect(document.getElementById(item.getAttribute("aria-describedby")!)?.textContent).toBe("No BB project is linked to this repository.");
    expect(within(card).getByRole("menuitem", { name: "Existing session…" })).toBeTruthy();
    expect(investigate).not.toHaveBeenCalled();
  } finally { slot.lifecycle.unmount(); }
  const linked = healthSlot(withProblems([problem("a", "critical", 5)]), failingMain(), app.navPanels, { rpc: { investigate } });
  try {
    const card = await linked.findByRole("region", { name: "CI health" });
    fireEvent.click(await within(card).findByRole("button", { name: "Investigate: Title a" }));
    fireEvent.click(within(card).getByRole("menuitem", { name: "New session" }));
    expect((await within(card).findByRole("alert")).textContent).toBe("The session could not be started.");
  } finally { linked.lifecycle.unmount(); }
});

test("Existing session… opens a picker of the project's sessions and sends the problem to the chosen one", async () => {
  const restoreDialog = mockNativeDialog();
  const investigate = vi.fn(async () => ({ threadId: "thr_b" }));
  const list = vi.fn(async () => threads);
  const signals = vi.fn(withProblems([problem("a", "critical", 5)]));
  const slot = healthSlot(signals, failingMain(), app.navPanels, { rpc: { investigate }, sdk: { threads: { list } } });
  try {
    const card = await slot.findByRole("region", { name: "CI health" });
    const trigger = await within(card).findByRole("button", { name: "Investigate: Title a" });
    fireEvent.click(trigger);
    fireEvent.click(within(card).getByRole("menuitem", { name: "Existing session…" }));
    const dialog = await slot.findByRole("dialog", { name: "Send to existing session" });
    expect(list).toHaveBeenCalledWith({ archived: false, limit: 50, offset: 0, projectId: "proj-1" });
    expect(within(dialog).getByText(/“Title a” is sent/)).toBeTruthy();
    expect(await within(dialog).findAllByRole("button", { name: /Fix flaky tests|Runner migration/ })).toHaveLength(2);
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Filter sessions" }), { target: { value: "migration" } });
    expect(within(dialog).queryByRole("button", { name: /Fix flaky tests/ })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: /Runner migration/ }));
    await vi.waitFor(() => expect(investigate).toHaveBeenCalledWith({ repository: "acme/widgets", id: "a", threadId: "thr_b" }));
    await vi.waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  } finally { slot.lifecycle.unmount(); restoreDialog(); }
});

test("a picker error stays in the dialog, and closing it returns focus to Investigate", async () => {
  const restoreDialog = mockNativeDialog();
  const investigate = vi.fn(async () => { throw new Error("Thread is archived."); });
  const slot = healthSlot(withProblems([problem("a", "critical", 5)], { projectId: null }), failingMain(), app.navPanels, { rpc: { investigate }, sdk: { threads: { list: vi.fn(async () => threads) } } });
  try {
    const card = await slot.findByRole("region", { name: "CI health" });
    const trigger = await within(card).findByRole("button", { name: "Investigate: Title a" });
    fireEvent.click(trigger);
    fireEvent.click(within(card).getByRole("menuitem", { name: "Existing session…" }));
    const dialog = await slot.findByRole("dialog");
    fireEvent.click(await within(dialog).findByRole("button", { name: /Fix flaky tests/ }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Thread is archived.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(slot.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  } finally { slot.lifecycle.unmount(); restoreDialog(); }
});

test("an investigating problem shows the session title as a link instead of the buttons", async () => {
  const handled = { state: "investigating", threadId: "thr_a", at: ago(1) };
  const slot = healthSlot(withProblems([problem("a", "critical", 5, { handled }), problem("b", "warning", 6)]), failingMain(), app.navPanels, { sdk: { threads: { get: vi.fn(async () => ({ title: "Fix flaky tests" })) } } });
  try {
    const card = await slot.findByRole("region", { name: "CI health" });
    const link = await within(card).findByRole("button", { name: "Fix flaky tests" });
    expect(link.closest("li")?.textContent).toContain("Investigating in Fix flaky tests");
    expect(within(link.closest("li") as HTMLElement).queryByRole("button", { name: /Investigate:|Dismiss:/ })).toBeNull();
    expect(within(problemRows(card)[0]).getByRole("button", { name: "Dismiss: Title b" })).toBeTruthy();
    expect(within(card).getByText("1 problem needs attention")).toBeTruthy();
    fireEvent.click(link);
    expect(slot.inspection.navigateCalls).toContainEqual({ method: "toThread", threadId: "thr_a" });
  } finally { slot.lifecycle.unmount(); }
});

test("a fix_pending problem sits under Handled with its PR as a link, and Restore clears it", async () => {
  vi.resetModules();
  let pending = true;
  const problemAction = vi.fn(async () => { pending = false; return { handled: null }; });
  const handled = { state: "fix_pending", ref: "#12", by: "agent", threadId: "thr_worker", at: ago(1) };
  const signals = () => ({ repositories: [jobRepo({ problems: [problem("a", "critical", 5, pending ? { handled } : {}), problem("b", "warning", 6, { handled: { state: "fix_pending", ref: "FIX-1", at: ago(1) } }),
    problem("c", "warning", 7, { handled: { state: "fix_pending", ref: "https://example.test/pr/3", at: ago(1) } })] })], actors });
  const slot = healthSlot(signals, failingMain(), (await loadPluginApp(() => import("./app"))).navPanels, { rpc: { problemAction } });
  try {
    const card = await slot.findByRole("region", { name: "CI health" });
    const handledList = within(await within(card).findByText("Handled · 3").then((summary) => summary.closest("details") as HTMLElement)).getByRole("list", { name: "Handled problems" });
    const rows = Array.from(handledList.querySelectorAll<HTMLElement>(":scope > li"));
    expect(within(rows[0]).getByRole("link", { name: "#12" }).getAttribute("href")).toBe("https://github.com/acme/widgets/pull/12");
    expect(rows[0].textContent).toContain("Fix pending: #12");
    expect(rows[1].textContent).toContain("Fix pending: FIX-1");
    expect(within(rows[1]).queryByRole("link", { name: "FIX-1" })).toBeNull();
    expect(within(rows[2]).getByRole("link", { name: "https://example.test/pr/3" }).getAttribute("href")).toBe("https://example.test/pr/3");
    fireEvent.click(within(rows[0]).getByRole("button", { name: "Restore: Title a" }));
    await vi.waitFor(() => expect(problemAction).toHaveBeenCalledWith({ repository: "acme/widgets", id: "a", action: "restore" }));
    await within(card).findByText("Handled · 2");
    expect(within(card).getByRole("list", { name: "Problems" }).textContent).toContain("Title a");
  } finally { slot.lifecycle.unmount(); }
});

test("Dismiss moves a problem under a collapsed Dismissed section where Restore brings it back", async () => {
  vi.resetModules();
  let dismissed = false;
  const problemAction = vi.fn(async (input: { action: string }) => { dismissed = input.action === "dismiss"; return { handled: null }; });
  const signals = () => ({ repositories: [jobRepo({ problems: [problem("a", "critical", 5, dismissed ? { handled: { state: "dismissed", at: ago(0) } } : {})] })], actors });
  const slot = healthSlot(signals, failingMain(), (await loadPluginApp(() => import("./app"))).navPanels, { rpc: { problemAction } });
  try {
    const card = await slot.findByRole("region", { name: "CI health" });
    fireEvent.click(await within(card).findByRole("button", { name: "Dismiss: Title a" }));
    await vi.waitFor(() => expect(problemAction).toHaveBeenCalledWith({ repository: "acme/widgets", id: "a", action: "dismiss" }));
    await within(card).findByText("All good");
    expect(within(card).queryByRole("list", { name: "Problems" })).toBeNull();
    const section = within(card).getByText("Handled · 1").closest("details")!;
    expect(section.open).toBe(false);
    fireEvent.click(within(section).getByRole("button", { name: "Restore: Title a" }));
    await vi.waitFor(() => expect(problemAction).toHaveBeenLastCalledWith({ repository: "acme/widgets", id: "a", action: "restore" }));
    await within(card).findByText("1 problem needs attention");
    expect(within(card).queryByText(/Handled ·/)).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test("Details keeps only the overview open; every other section is a closed <details> with its count and hint", async () => {
  const slot = healthSlot(() => ({ repositories: [jobRepo()], actors }), failingMain(), await freshPanels());
  try {
    const card = await slot.findByRole("region", { name: "CI health" });
    const causes = await within(card).findByRole("region", { name: "Failure causes" });
    const details = Array.from(card.querySelectorAll(":scope > details"));
    expect(details).toHaveLength(1);
    const [all] = details as HTMLDetailsElement[];
    expect(all.open).toBe(false);
    expect(all.querySelector(":scope > summary")?.textContent).toBe("Details");
    expect(all.contains(within(card).getByRole("region", { name: "CI problems" }))).toBe(false);
    expect(all.contains(within(card).getByText("Passed"))).toBe(true);
    expect(Array.from(all.querySelectorAll("h5")).map((heading) => heading.textContent)).toEqual(["Outcomes", "Failure causes"]);
    const names = ["Pass rates", "Top failing workflows", "Runner pools", "Runner losses", "Reruns", "Lower-priority events", "Resolved incidents", "Mass runner losses"];
    const sections = names.map((name) => { const section = within(card).getByRole("region", { name }); expect(all.contains(section)).toBe(true); return section; });
    // Each nested section is a closed <details> with a real <summary>; "Latest failed runs" is the last, lazy one.
    expect(sections.map((section) => (section.querySelector("details") as HTMLDetailsElement).open)).toEqual(names.map(() => false));
    expect(Array.from(all.querySelectorAll("summary")).map((summary) => summary.textContent)).toEqual([
      "Details", "Pass rates — main 0% · PRs —", "Top failing workflows · 1 — worst: Unit tests", "Runner pools · 3 — 1 stalled", "Runner losses · 2 — mostly Integration tests",
      "Reruns · 1 — all passed after rerun", "Lower-priority events · 1", "Resolved incidents · 1", "Mass runner losses · 1", "Latest failed runs"]);
    expect(card.textContent).not.toContain("Needs attention");
    const text = (name: string) => within(card).getByRole("region", { name }).textContent;
    const values: Record<string, Element | null> = Object.fromEntries(Array.from(causes.querySelectorAll("dl > div")).map((row) => [row.querySelector("dt")?.textContent, row.querySelector("dd")]));
    expect(Object.entries(values).map(([key, dd]) => [key, dd?.textContent])).toEqual([["Runner losses", "2"], ["Flaky jobs", "1"], ["Network/tool errors", "3"], ["Real failures", "4"]]);
    expect(values["Runner losses"]?.className).toContain("text-destructive-text");
    expect(causes.textContent).toContain("Excluded: 5 superseded by newer runs, 6 cancelled manually, 7 cancelled with the run, 8 aggregator jobs, 1 timed out");
    expect(causes.textContent).not.toContain("recognizable cause");
    expect(causes.textContent).toContain("Job-level causes are kept for the last 14 days");
    expect(text("Runner pools")).toContain("stuck-pool · 0 running · 3 waiting");
    expect(text("Runner pools")!.indexOf("stuck-pool")).toBeLessThan(text("Runner pools")!.indexOf("self-hosted"));
    expect(text("Runner pools")).toContain("self-hosted · 12 running · 0 waiting");
    expect(text("Runner pools")).toContain("Idle: idle-pool");
    expect(within(card).getByText(/stuck-pool · 0 running/).className).toContain("text-destructive-text");
    expect(text("Runner losses")).toContain("By pool");
    expect(text("Runner losses")).toContain("Integration tests — 2 losses · 51 min runner time");
    expect(text("Reruns")).toContain("CI #7 (feature) failed → passed · 4 min repeated");
    expect(within(card).getByRole("link", { name: "CI #7" })).toBeTruthy();
    expect(text("Lower-priority events")).toContain("Flaky jobs — 1 open");
    expect(text("Resolved incidents")).toMatch(/Runner lost on main: Lint — resolved (59 min|1 h) ago/);
    expect(text("Resolved incidents")).not.toContain("what old");
    expect(text("Top failing workflows")).toContain("Unit tests — 3 failed · 0% passed");
    const mass = within(card).getByRole("region", { name: "Mass runner losses" });
    expect(mass.textContent).toMatch(/19 Oct, \d\d:\d\d–\d\d:\d\d · 3 runners · 2 runs/);
    expect(mass.textContent).not.toContain("r1");
    expect(mass.querySelector("p")?.getAttribute("title")).toBe("Runners: r1, r2, r3");
  } finally { slot.lifecycle.unmount(); }
});

test("Excluded lists only non-zero items and disappears when all are zero", async () => {
  const some = jobRepo({ failureCounts: { superseded: 1200, refused: 3, timeout: 2 } });
  const none = jobRepo({ failureCounts: { real: 1 } });
  for (const [repository, expected] of [[some, "Excluded: 1,200 superseded by newer runs, 3 refused by design, 2 timed out"], [none, null]] as const) {
    const slot = healthSlot(() => ({ repositories: [repository], actors }), failingMain(), await freshPanels());
    try {
      const causes = await within(await slot.findByRole("region", { name: "CI health" })).findByRole("region", { name: "Failure causes" });
      if (expected) expect(causes.textContent).toContain(expected); else expect(causes.textContent).not.toContain("Excluded");
      if (expected) expect(causes.textContent).not.toContain("cancelled");
    } finally { slot.lifecycle.unmount(); }
  }
});

test("duration and time helpers", () => {
  expect([0, 45000, 32 * 60000, 65 * 60000, 120 * 60000].map(duration)).toEqual(["0 s", "45 s", "32 min", "1 h 5 min", "2 h"]);
  const now = new Date(2026, 10, 5, 12, 0).getTime();
  expect([new Date(2026, 10, 5, 8, 5), new Date(2026, 10, 4, 18, 16), new Date(2026, 10, 3, 14, 5)].map((date) => when(date.toISOString(), now)))
    .toEqual(["today 08:05", "yesterday 18:16", "3 Nov, 14:05"]);
});

test("empty secondary blocks are not rendered and the zero causes stay in plain style", async () => {
  const empty = jobRepo({ live: { pools: [], truncated: false, polledAt: null }, signals: [], problems: [], runnerLosses: { byPool: {}, byJob: {}, byDay: {} }, massCancels: [], reruns: [], failureCounts: {},
    window: { since: "2026-10-01T00:00:00.000Z", until: "2026-10-15T00:00:00.000Z" } });
  const slot = healthSlot(() => ({ repositories: [empty], actors }), { ...failingMain(), alerts: [] }, await freshPanels());
  try {
    const card = await slot.findByRole("region", { name: "CI health" });
    const causes = await within(card).findByRole("region", { name: "Failure causes" });
    expect(Array.from(causes.querySelectorAll("dd")).map((dd) => dd.textContent)).toEqual(["0", "0", "0", "0"]);
    expect(causes.querySelector("dd")?.className).not.toContain("text-destructive-text");
    expect(Array.from(card.querySelectorAll("section[aria-label]")).map((section) => section.getAttribute("aria-label"))).toEqual(["CI problems", "Outcomes", "Failure causes", "Pass rates", "Top failing workflows"]);
    expect(causes.textContent).not.toContain("Job-level causes");
    expect(within(card).getByText("All good")).toBeTruthy();
  } finally { slot.lifecycle.unmount(); }
});

test("CI health explains a range older than the job history and the running backfill", async () => {
  const loading = jobRepo({ backfill: { remaining: 4640, failed: 0, pausedUntil: null, coveredSince: "2026-10-18T00:00:00.000Z" } });
  const slot = healthSlot(() => ({ repositories: [loading], actors }), failingMain(), await freshPanels());
  try {
    await vi.waitFor(() => expect(slot.getByRole("region", { name: "Failure causes" }).textContent).toContain("Loading job history: 4,640 attempts left"));
    expect(slot.getByRole("region", { name: "Failure causes" }).textContent).toMatch(/Job-level causes cover .* onward — history is still loading/);
  } finally { slot.lifecycle.unmount(); }
});

test("a failing signals request keeps the run-level card and offers one retry", async () => {
  vi.resetModules(); // fresh module: no cached job-level answer from an earlier test
  const signals = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ repositories: [jobRepo()], actors });
  const slot = healthSlot(signals, failingMain(), (await loadPluginApp(() => import("./app"))).navPanels);
  try {
    const card = await slot.findByRole("region", { name: "CI health" });
    const retry = await within(card).findByRole("button", { name: "Retry" });
    expect(within(card).getAllByRole("alert")).toHaveLength(1);
    expect(within(card).getByText("Passed")).toBeTruthy();
    expect(within(card).queryByRole("region", { name: "Failure causes" })).toBeNull();
    fireEvent.click(retry);
    expect(await within(card).findByRole("region", { name: "Failure causes" })).toBeTruthy();
    expect(within(card).queryByRole("alert")).toBeNull();
    expect(within(card).getByText("2 problems need attention")).toBeTruthy();
  } finally { slot.lifecycle.unmount(); }
});

test("with no open problems the outcomes overview sits in the card; with problems it moves into Details", async () => {
  for (const [problems, inside] of [[[], false], [[problem("a", "warning", 5)], true]] as const) {
    const slot = healthSlot(withProblems([...problems]));
    try {
      const card = await slot.findByRole("region", { name: "CI health" });
      const outcomes = await within(card).findByRole("region", { name: "Outcomes" });
      expect(!!outcomes.closest("details")).toBe(inside);
    } finally { slot.lifecycle.unmount(); }
  }
});

test("switching to a range without a snapshot does not show the previous range's numbers", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: {
    snapshot: (range: unknown) => (range as { days: number }).days === 14 ? null : data,
    metrics: (range: unknown) => (range as { days: number }).days === 14 ? new Promise(() => {}) : data,
  }, settings: {} });
  try {
    await act(async () => {});
    expect(slot.getByText("12.0%")).toBeTruthy();
    pickRange(slot, "2w");
    await act(async () => {});
    expect(slot.queryByText("12.0%")).toBeNull();
    expect(slot.getByRole("status", { name: "Loading GitHub metrics…" })).toBeTruthy();
  } finally { slot.lifecycle.unmount(); }
});

test("a loading progress line shows runs and percentage while pending and disappears afterwards", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => new Promise(() => {}) }, settings: {} });
  try {
    await act(async () => {});
    const empty = { value: null, detail: "Loading…", series: null, error: null, seriesError: null };
    const progress = (metrics: object, startedAt: number) => slot.behavior.emitRealtime("metrics-progress", { selection: JSON.stringify({ days: 7 }), startedAt, metrics });
    await progress({ ...repo, ci: empty, ciOutcomes: null, pending: ["ci"], loading: { runs: 1240, done: 2, total: 5 } }, 1);
    expect(slot.getByText(/Loading CI history from GitHub · 1,240 runs so far · 40% · first load of a longer range can take a few minutes/)).toBeTruthy();
    await progress({ ...repo, pending: [] }, 2);
    expect(slot.queryByText(/Loading CI history from GitHub/)).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test("history chart cards are switchable, never duplicate a chart and remember the choice", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const dates = metric.series.map((point) => point.date);
  const trends = {
    durationMedian: dates.map((date, index) => ({ date, value: index === 0 ? null : index * 252_000 })),
    lines: dates.map((date, index) => ({ date, value: index === 6 ? 1234 + 840 : 0, parts: [{ key: "additions", value: index === 6 ? 1234 : 0 }, { key: "deletions", value: index === 6 ? 840 : 0 }] })),
  };
  const render = () => renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [{ ...repo, trends }] }) }, settings: {} });
  const names = (select: HTMLElement) => within(select).getAllByRole("option").map((option) => option.textContent);
  const slot = render();
  try {
    const first = await slot.findByRole("combobox", { name: "First chart" });
    const second = slot.getByRole("combobox", { name: "Second chart" });
    expect(names(first)).not.toContain("Deployment throughput");
    expect(names(second)).not.toContain("CI pass rate over time");
    expect(names(first)).toContain("Median CI run duration");
    fireEvent.change(first, { target: { value: "durationMedian" } });
    const figure = slot.getByRole("figure", { name: "Median CI run duration" });
    expect(slot.queryByRole("figure", { name: "CI pass rate over time" })).toBeNull();
    expect(names(second)).toContain("CI pass rate over time");
    expect(names(second)).not.toContain("Median CI run duration");
    // Empty buckets show "—"; the others use the compact duration format.
    expect(within(figure).getAllByRole("button", { name: /^Median CI run duration · .* · —/ })).toHaveLength(1);
    expect(within(figure).getByRole("button", { name: /· 4m 12s ·/ })).toBeTruthy();
    fireEvent.change(second, { target: { value: "lines" } });
    const lines = slot.getByRole("figure", { name: "Lines changed" });
    const bars = within(lines).getAllByRole("button", { name: /^Lines changed ·/ });
    const latest = bars.at(-1)!;
    expect(latest.hasAttribute("title")).toBe(false);
    // Hovering a bar shows one card at the cursor: label, exact value; the newest interval is still running. Leaving hides it.
    fireEvent.mouseMove(latest, { clientX: 40, clientY: 30 });
    expect(slot.getByRole("tooltip").textContent).toContain("(so far)");
    expect(slot.getByRole("tooltip").textContent).toContain("1,234 added, 840 deleted");
    fireEvent.mouseLeave(latest);
    expect(slot.queryByRole("tooltip")).toBeNull();
    expect(latest.getAttribute("aria-label")).toContain("1,234 added, 840 deleted");
    // Grouped bars share the largest single part as scale: the scale tops at 1,500, additions 1234 → 82%, deletions 840 → 56%.
    const [added, deleted] = ["bg-diff-added/60", "bg-diff-removed/60"].map((name) => latest.querySelector<HTMLElement>(`[class~="${name}"]`)!);
    expect(added.compareDocumentPosition(deleted) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(added.parentElement).toBe(deleted.parentElement);
    expect(parseFloat(added.style.height)).toBeCloseTo(1234 / 1500 * 100, 1);
    expect(parseFloat(deleted.style.height)).toBeCloseTo(840 / 1500 * 100, 1);
    fireEvent.mouseMove(bars[0]!, { clientX: 10, clientY: 30 });
    expect(slot.getByRole("tooltip").textContent).toContain("0 added, 0 deleted");
    fireEvent.mouseLeave(bars[0]!);
    expect(lines.textContent).not.toContain("+1.2K");
    expect(slot.getByText("added")).toBeTruthy();
  } finally { slot.lifecycle.unmount(); }
  const remounted = render();
  try {
    expect(await remounted.findByRole("figure", { name: "Median CI run duration" })).toBeTruthy();
    expect(remounted.getByRole("figure", { name: "Lines changed" })).toBeTruthy();
  } finally { remounted.lifecycle.unmount(); }
});

test("a series that is still loading shows a skeleton and storage failures fall back to the default charts", async () => {
  vi.resetModules();
  localStorage.setItem("ci-dashboard:history-charts", JSON.stringify(["runs", "runs"]));
  const isolated = await loadPluginApp(() => import("./app"));
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => data }, settings: {} });
  try {
    expect(await slot.findByRole("figure", { name: "CI pass rate over time" })).toBeTruthy();
    fireEvent.change(slot.getByRole("combobox", { name: "First chart" }), { target: { value: "failedRuns" } });
    expect(slot.getByRole("figure", { name: "Failed CI runs" }).textContent).toContain("History is unavailable.");
  } finally { slot.lifecycle.unmount(); }
});

test("run-based charts default to the heaviest workflow, can pool all workflows and remember the choice", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const dates = metric.series.map((point) => point.date);
  const flat = (value: number) => dates.map((date) => ({ date, value }));
  const row = (id: number, name: string, successMs: number, median: number) => ({ id, name, total: 3, successMs,
    durationMedian: flat(median), durationP90: flat(median), runs: flat(3), failedRuns: flat(0), startDelay: flat(1000) });
  // The tiny workflow outnumbers the pipeline, so the pooled median is misleadingly short.
  const trends = { ...row(0, "", 0, 12_000), workflows: [row(5, "Pipeline", 9_000_000, 1_500_000), row(8, "Bookkeeping", 60_000, 10_000)] };
  const render = () => renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [{ ...repo, trends }] }) }, settings: {} });
  const latest = (slot: ReturnType<typeof render>, title: string) => slot.getAllByRole("button", { name: new RegExp(`^${title} ·`) }).at(-1)!.getAttribute("aria-label");
  localStorage.setItem("ci-dashboard:history-charts", JSON.stringify([{ chart: "durationMedian" }, { chart: "commits", workflow: 99 }]));
  const slot = render();
  try {
    const workflow = await slot.findByRole("combobox", { name: "First chart workflow" });
    expect((workflow as HTMLSelectElement).value).toBe("5");
    expect(within(workflow).getAllByRole("option").map((option) => option.textContent)).toEqual(["All workflows", "Pipeline", "Bookkeeping"]);
    expect(slot.getByRole("figure", { name: "Median CI run duration" }).textContent).toContain("Pipeline");
    expect(latest(slot, "Median CI run duration")).toContain("25m 0s");
    // Only run-based charts have a workflow select.
    expect(slot.queryByRole("combobox", { name: "Second chart workflow" })).toBeNull();
    fireEvent.change(workflow, { target: { value: "all" } });
    expect(latest(slot, "Median CI run duration")).toContain("12s");
    expect(slot.getByRole("figure", { name: "Median CI run duration" }).textContent).toContain("All workflows");
    fireEvent.change(slot.getByRole("combobox", { name: "First chart workflow" }), { target: { value: "8" } });
    expect(latest(slot, "Median CI run duration")).toContain("10s");
  } finally { slot.lifecycle.unmount(); }
  const remounted = render();
  try {
    expect(((await remounted.findByRole("combobox", { name: "First chart workflow" })) as HTMLSelectElement).value).toBe("8");
  } finally { remounted.lifecycle.unmount(); }
  // A stored workflow that is no longer in the data falls back to the default one.
  localStorage.setItem("ci-dashboard:ci-filter", JSON.stringify({ "acme/widgets": { workflow: 404 } }));
  const stale = render();
  try {
    expect(((await stale.findByRole("combobox", { name: "First chart workflow" })) as HTMLSelectElement).value).toBe("5");
  } finally { stale.lifecycle.unmount(); }
});

test("sample-based charts default to the workflow's main event, share one Workflow/Event choice and can pool all events", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const dates = metric.series.map((point) => point.date);
  const flat = (value: number, count?: number) => dates.map((date) => ({ date, value, ...(count === undefined ? {} : { count }) }));
  const entry = (total: number, minutes: number, count: number, runs: number) => ({ total, successMs: total * minutes * 60_000,
    durationMedian: flat(minutes * 60_000, count), durationP90: flat(minutes * 60_000, count), runs: flat(runs), failedRuns: flat(0), startDelay: flat(1000, count) });
  // Merge-queue runs are slow and fewer; the light pull_request runs would pull a pooled median down to 8m.
  const events = [{ event: "merge_group", ...entry(49, 30, 49, 20) }, { event: "pull_request", ...entry(300, 7, 300, 50) }];
  const trends = { workflows: [
    { id: 5, name: "CI", ...entry(349, 8, 349, 70), successMs: 9e9, events },
    { id: 8, name: "Docs", ...entry(2, 1, 2, 2), events: [{ event: "push", ...entry(2, 1, 2, 2) }] },
  ] };
  localStorage.setItem("ci-dashboard:history-charts", JSON.stringify([{ chart: "durationMedian" }, { chart: "runs" }]));
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [{ ...repo, trends }] }) }, settings: {} });
  const latest = (title: string) => slot.getAllByRole("button", { name: new RegExp(`^${title} ·`) }).at(-1)!;
  const value = (name: string) => (slot.getByRole("combobox", { name }) as HTMLSelectElement).value;
  try {
    const event = await slot.findByRole("combobox", { name: "First chart event" }) as HTMLSelectElement;
    expect(event.value).toBe("merge_group");
    expect(within(event).getAllByRole("option").map((option) => option.textContent)).toEqual(["All events", "merge_group · 49 runs", "pull_request · 300 runs"]);
    const figure = slot.getByRole("figure", { name: "Median CI run duration" });
    // The note no longer repeats the event the picker shows.
    expect(figure.textContent).toContain("successful runs");
    expect(figure.textContent).not.toContain("successful runs · merge_group");
    expect(latest("Median CI run duration").getAttribute("aria-label")).toContain("30m 0s · median of 49 successful merge_group runs; failed, cancelled and skipped runs excluded");
    // One choice for every picker: the count chart follows the shared event too.
    expect(value("Second chart event")).toBe("merge_group");
    expect(value("Timing event")).toBe("merge_group");
    expect(latest("CI runs").getAttribute("aria-label")).toContain("· 20 ·");
    fireEvent.change(slot.getByRole("combobox", { name: "Second chart event" }), { target: { value: "all" } });
    expect(value("First chart event")).toBe("all");
    expect(value("Timing event")).toBe("all");
    expect(latest("CI runs").getAttribute("aria-label")).toContain("· 70 ·");
    expect(latest("Median CI run duration").getAttribute("aria-label")).toContain("8m 0s · median of 349 successful runs;");
    fireEvent.change(event, { target: { value: "pull_request" } });
    expect(latest("Median CI run duration").getAttribute("aria-label")).toContain("7m 0s");
    expect(value("Second chart event")).toBe("pull_request");
    // A single-event workflow has nothing to split; the stored event does not survive the switch.
    fireEvent.change(slot.getByRole("combobox", { name: "First chart workflow" }), { target: { value: "8" } });
    expect(slot.queryByRole("combobox", { name: "First chart event" })).toBeNull();
    expect(value("Second chart workflow")).toBe("8");
    expect(value("Timing workflow")).toBe("8");
    expect(JSON.parse(localStorage.getItem("ci-dashboard:ci-filter")!)).toEqual({ "acme/widgets": { workflow: 8 } });
    // Switching back keeps the default event of the busiest workflow.
    fireEvent.change(slot.getByRole("combobox", { name: "First chart workflow" }), { target: { value: "5" } });
    expect(value("First chart event")).toBe("merge_group");
  } finally { slot.lifecycle.unmount(); }
});

test("each repository keeps its own Workflow/Event choice across tab switches and a remount", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const dates = metric.series.map((point) => point.date);
  const flat = (value: number) => dates.map((date) => ({ date, value }));
  const row = (id: number, name: string, successMs: number) => ({ id, name, total: 3, successMs, durationMedian: flat(1000), durationP90: flat(1000), runs: flat(3), failedRuns: flat(0), startDelay: flat(1000) });
  const repoOf = (repository: string, ids: [number, number]) => ({ ...repo, repository, trends: { workflows: [row(ids[0], "Pipeline", 9e6), row(ids[1], "Docs", 1e3)] } });
  const metrics = () => ({ ...data, repositories: [repoOf("acme/widgets", [5, 8]), repoOf("acme/other", [5, 9])] });
  localStorage.setItem("ci-dashboard:history-charts", JSON.stringify([{ chart: "durationMedian" }, { chart: "runs" }]));
  const render = () => renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics }, settings: {} });
  const workflow = (slot: ReturnType<typeof render>) => (slot.getByRole("combobox", { name: "First chart workflow" }) as HTMLSelectElement).value;
  const slot = render();
  try {
    await slot.findByRole("combobox", { name: "First chart workflow" });
    fireEvent.change(slot.getByRole("combobox", { name: "First chart workflow" }), { target: { value: "8" } });
    await pickRepository(slot, "Other");
    await slot.findByRole("region", { name: "acme/other" });
    expect(workflow(slot)).toBe("5");
    fireEvent.change(slot.getByRole("combobox", { name: "First chart workflow" }), { target: { value: "all" } });
    await pickRepository(slot, "Widgets");
    await slot.findByRole("region", { name: "acme/widgets" });
    expect(workflow(slot)).toBe("8");
  } finally { slot.lifecycle.unmount(); }
  expect(JSON.parse(localStorage.getItem("ci-dashboard:ci-filter")!)).toEqual({ "acme/widgets": { workflow: 8 }, "acme/other": { workflow: "all" } });
  const remounted = render();
  try {
    await remounted.findByRole("region", { name: "acme/widgets" });
    expect(workflow(remounted)).toBe("8");
  } finally { remounted.lifecycle.unmount(); }
});

test("the old per-chart workflow and event migrate once to the repository that has that workflow", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const dates = metric.series.map((point) => point.date);
  const flat = (value: number) => dates.map((date) => ({ date, value }));
  const row = (id: number, successMs: number) => ({ id, name: `Workflow ${id}`, total: 3, successMs, durationMedian: flat(1000), durationP90: flat(1000), runs: flat(3), failedRuns: flat(0), startDelay: flat(1000) });
  const trends = { workflows: [row(5, 9e6), row(8, 1e3)] };
  // The first slot names a workflow this repository does not have; the second one does.
  localStorage.setItem("ci-dashboard:history-charts", JSON.stringify([{ chart: "durationMedian", workflow: 404, event: "push" }, { chart: "runs", workflow: 8, event: "push" }]));
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [{ ...repo, trends }] }) }, settings: {} });
  try {
    const select = await slot.findByRole("combobox", { name: "First chart workflow" }) as HTMLSelectElement;
    await vi.waitFor(() => expect(select.value).toBe("8"));
    expect(JSON.parse(localStorage.getItem("ci-dashboard:ci-filter")!)).toEqual({ "acme/widgets": { workflow: 8, event: "push" } });
    // Slots keep only the chart for what was migrated; the other repository's old id stays for its own migration.
    expect(JSON.parse(localStorage.getItem("ci-dashboard:history-charts")!)).toEqual([{ chart: "durationMedian", workflow: 404, event: "push" }, { chart: "runs" }]);
  } finally { slot.lifecycle.unmount(); }
});

test("CI run timings default to the workflow's main event and list every event's median in the breakdown", async () => {
  const started = "2026-10-20T00:00:00Z";
  const row = (id: number, event: string, minutes: number) => ({ id, workflow_id: 1, name: "CI", head_branch: "main", event, conclusion: "success", created_at: started, run_started_at: started,
    updated_at: new Date(Date.parse(started) + minutes * 60_000).toISOString() });
  const ciInsights = summarizeCi([...[30, 30, 30].map((minutes, index) => row(index + 1, "merge_group", minutes)), ...[6, 8, 10, 12, 14].map((minutes, index) => row(index + 10, "pull_request", minutes))], "main");
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [{ ...repo, ciInsights, trends: trendsFor(ciInsights), ciOutcomes: { success: 8 } }] }) }, settings: {} });
  try {
    const card = await slot.findByRole("region", { name: "CI run timings" });
    const median = () => within(card).getByText("Median", { selector: "dt" }).nextElementSibling?.textContent;
    const event = await within(card).findByRole("combobox", { name: "Timing event" }) as HTMLSelectElement;
    expect(event.value).toBe("merge_group");
    expect(median()).toBe("30m 0s");
    expect(card.textContent).toContain("successful runs only");
    fireEvent.change(event, { target: { value: "pull_request" } });
    expect(median()).toBe("10m 0s");
    fireEvent.change(event, { target: { value: "all" } });
    expect(median()).toBe("13m 0s");
    expect(within(card).getByRole("list", { name: "Workflow timings" }).textContent).toContain("merge_group 30m 0s · n 3pull_request 10m 0s · n 5");
  } finally { slot.lifecycle.unmount(); }
});

test("compact signals retain open and newest recent resolved incidents", async () => {
  const { compactSignalsRow, repositorySignalsSchema, signalsOutputSchema } = await import("./ci-signals-contract");
  const resolved = Array.from({ length: 12 }, (_, i) => jobSignal(`r${i}`, "flake", "info", i, {}, { open: false, until: ago(i) }));
  const row = repositorySignalsSchema.parse(jobRepo({ failureCountsByEvent: {}, poolTimings: {}, poolTimingsByEvent: {}, failureCounts: { ...jobRepo().failureCounts, refused: 0 }, reruns: [], signals: [jobSignal("open", "flake", "info", 1, {}), ...resolved.reverse(), jobSignal("old", "flake", "info", 1, {}, { open: false, until: ago(8 * 24 * 60) })] }));
  const compact = compactSignalsRow(row, Date.now());
  expect(compact.signals.map((s) => s.id)).toEqual(["open", ...Array.from({ length: 10 }, (_, i) => `r${i}`)]);
  expect(compact).not.toHaveProperty("failures");
  expect(compact).not.toHaveProperty("poolTimings");
  expect(compact).not.toHaveProperty("poolTimingsByEvent");
  expect(compact).not.toHaveProperty("failureCountsByEvent");
  expect(signalsOutputSchema.safeParse({ repositories: [compact], actors }).success).toBe(true);
});

test("signals events filter repositories and coalesce in-flight refreshes", async () => {
  let finish!: (value: unknown) => void;
  const signals = vi.fn((_input: unknown) => new Promise((resolve) => { finish = resolve; }));
  const slot = healthSlot(signals, failingMain(), await freshPanels());
  try {
    await vi.waitFor(() => expect(signals).toHaveBeenCalledTimes(1));
    expect(signals.mock.calls[0][0]).toMatchObject({ repository: "acme/widgets", compact: true });
    await slot.behavior.emitRealtime("signals-changed", { repository: "acme/other" });
    expect(signals).toHaveBeenCalledTimes(1);
    await slot.behavior.emitRealtime("signals-changed", { repository: "acme/widgets" });
    await slot.behavior.emitRealtime("signals-changed", {});
    expect(signals).toHaveBeenCalledTimes(1);
    await act(async () => finish({ repositories: [jobRepo()], actors }));
    await vi.waitFor(() => expect(signals).toHaveBeenCalledTimes(2));
    await act(async () => finish({ repositories: [jobRepo()], actors }));
    expect(signals).toHaveBeenCalledTimes(2);
  } finally { slot.lifecycle.unmount(); }
});

test("range changes keep open problems but hide old failure counts", async () => {
  const month = { ...data, repositories: [{ ...repo, range: resolveRange({ days: 30 }), ciInsights: failingMain() }] };
  let calls = 0;
  const signals = vi.fn(() => ++calls === 1 ? { repositories: [jobRepo({ problems: [problem("range", "critical", 1)] })], actors } : new Promise(() => {}));
  const slot = renderSlot((await freshPanels())[0], { subPath: "" }, { rpc: { snapshot: (selection: unknown) => (selection as { days: number }).days === 30 ? month : null, metrics: (selection: unknown) => (selection as { days: number }).days === 30 ? month : ({ ...data, repositories: [{ ...repo, ciInsights: failingMain() }] }), signals }, settings: {} });
  try {
    await slot.findByText("Title range");
    pickRange(slot, "1m");
    await slot.findByText("Last 30 days");
    await vi.waitFor(() => expect(signals.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(slot.getByText("Title range")).toBeTruthy();
    fireEvent.click(slot.getByText("Details"));
    expect(slot.getByLabelText("Loading failure causes")).toBeTruthy();
  } finally { slot.lifecycle.unmount(); }
});

test("niceTicks steps durations in s, m and h and counts in 1/2/5 × 10ⁿ", () => {
  expect(niceTicks(252_000, "duration")).toEqual({ top: 360_000, ticks: [0, 120_000, 240_000, 360_000] });
  expect(niceTicks(5 * 3_600_000, "duration")).toEqual({ top: 6 * 3_600_000, ticks: [0, 2, 4, 6].map((h) => h * 3_600_000) });
  expect(niceTicks(40 * 3_600_000, "duration").top).toBe(48 * 3_600_000);
  expect(niceTicks(1234, "count")).toEqual({ top: 1500, ticks: [0, 500, 1000, 1500] });
  expect(niceTicks(7, "count")).toEqual({ top: 10, ticks: [0, 5, 10] });
  expect(niceTicks(1, "count")).toEqual({ top: 1, ticks: [0, 1] });
});

test("only the interval still running is marked, from the range and the real bucket bounds", () => {
  const now = new Date("2026-10-20T09:00:00Z");
  const dates = (range: ReturnType<typeof resolveRange>) => {
    const count = Math.ceil((Date.parse(range.until) - Date.parse(range.since)) / range.bucketMs);
    return Array.from({ length: count }, (_, index) => new Date(Math.min(Date.parse(range.until), Date.parse(range.since) + (index + 1) * range.bucketMs)).toISOString());
  };
  // A past custom range whose length is not a multiple of the bucket: nothing is running.
  const past = resolveRange({ start: "2026-10-01", end: "2026-10-10" }, now);
  expect(inProgressIndex(past, dates(past), now.getTime())).toBe(-1);
  // Through today, and a preset: the last bucket.
  const through = resolveRange({ start: "2026-10-01", end: "2026-10-20" }, now);
  expect(inProgressIndex(through, dates(through), now.getTime())).toBe(dates(through).length - 1);
  const week = resolveRange({ days: 7 }, now);
  expect(inProgressIndex(week, dates(week), now.getTime())).toBe(dates(week).length - 1);
  // Today in 4-hour slots: only the slot holding "now" (08:00–12:00), not the upcoming ones.
  const today = resolveRange({ days: 1 }, now);
  const slots = Array.from({ length: 6 }, (_, index) => new Date(Date.parse(today.since) + (index + 1) * today.bucketMs).toISOString());
  expect(inProgressIndex(today, slots, now.getTime())).toBe(2);
  // A background refresh keeps the previous series: its last bucket ends before the new `until`, and is still the running one.
  const stale = dates(week).map((date, index, all) => index === all.length - 1 ? new Date(Date.parse(week.until) - 5 * 60_000).toISOString() : date);
  expect(inProgressIndex(week, stale, now.getTime())).toBe(stale.length - 1);
});

test("chart bars carry a scale and a hover card instead of value labels, mark the running interval and thin dense labels", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const render = (repository: object) => renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [repository] }) }, settings: {} });
  const slot = render(repo);
  try {
    const figure = await slot.findByRole("figure", { name: "Deployment throughput" });
    const bars = within(figure).getAllByRole("button", { name: /^Deployment throughput ·/ });
    expect(bars).toHaveLength(7);
    // Values 1..7: the scale tops at 10 in steps of 5, with dashed grid lines and no sideways scroll.
    expect(Array.from(figure.querySelectorAll("[aria-hidden=true].text-right > span")).map((tick) => tick.textContent)).toEqual(["0", "5", "10"]);
    expect(figure.querySelectorAll(".border-dashed")).toHaveLength(2);
    expect(figure.querySelector(".overflow-x-auto")).toBeNull();
    expect(figure.innerHTML).not.toContain("minmax(38px");
    // No value or "n" line above a bar: the exact value is in its hover card, which replaces the native title.
    bars.forEach((bar) => expect(bar.hasAttribute("title")).toBe(false));
    // The card is not inside the bar: one card for the group, outside the slots that clip for the expand animation.
    expect(bars[0].textContent).toBe("");
    fireEvent.mouseMove(bars[0], { clientX: 10, clientY: 10 });
    const card = slot.getByRole("tooltip");
    expect(card.textContent).toBe("13 Oct1");
    expect(card.parentElement!.getAttribute("aria-label")).toBe("History charts");
    fireEvent.blur(bars[0]);
    expect(slot.queryByRole("tooltip")).toBeNull();
    // Only the last bucket of a live range is hatched, and it reads "so far" in the label and the card.
    expect(bars.map((bar) => bar.getAttribute("aria-label")!.includes("(so far)"))).toEqual([false, false, false, false, false, false, true]);
    fireEvent.mouseMove(bars.at(-1)!, { clientX: 10, clientY: 10 });
    expect(slot.getByRole("tooltip").textContent).toContain("(so far)");
    expect(bars.map((bar) => !!bar.querySelector(".outline-dashed"))).toEqual([false, false, false, false, false, false, true]);
  } finally { slot.lifecycle.unmount(); }
  // A past custom range has no running interval; 14 bars show every second date label, ending with the last.
  const range = resolveRange({ start: "2026-10-01", end: "2026-10-14" }, new Date("2026-10-20T12:00:00Z"));
  const dense = { ...metric, series: Array.from({ length: 14 }, (_, index) => ({ date: new Date(Date.parse(range.since) + (index + 1) * 86_400_000).toISOString(), value: index })) };
  const past = render({ ...repo, range, deployments: dense });
  try {
    const figure = await past.findByRole("figure", { name: "Deployment throughput" });
    expect(figure.innerHTML).not.toContain("so far");
    const labels = Array.from(figure.querySelectorAll(".mt-2.grid > span")).map((label) => label.textContent);
    expect(labels).toHaveLength(14);
    expect(labels.filter(Boolean)).toHaveLength(7);
    expect(labels.at(-1)).toBe("14 Oct");
  } finally { past.lifecycle.unmount(); }
});

test("axis labels of sub-day bars stack and thin out on a narrow panel so they never overlap, and stay on one line where they fit", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  // Seven 12-hour bars: "13 Oct at 12:00" is about 113px wide; a bar column is axis width / 7.
  const range = resolveRange({ days: 3 }, new Date("2026-10-20T12:00:00Z"));
  const series = Array.from({ length: 7 }, (_, index) => ({ date: new Date(Date.parse(range.since) + (index + 1) * range.bucketMs).toISOString(), value: index + 1 }));
  const measure = (width: number) => vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return new DOMRect(0, 0, this.matches(".mt-2.grid") ? width : 0, 0);
  });
  const render = async (width: number) => {
    const spy = measure(width);
    const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [{ ...repo, range, deployments: { ...metric, series } }] }) }, settings: {} });
    const figure = await slot.findByRole("figure", { name: "Deployment throughput" });
    return { slot, spy, labels: Array.from(figure.querySelectorAll(".mt-2.grid > span")) };
  };
  // About a 390px phone: columns of ~40px. Date and time stack, and every second label is shown, ending with the last.
  const narrow = await render(283);
  try {
    expect(narrow.labels.map((label) => label.querySelectorAll("span").length)).toEqual([2, 0, 2, 0, 2, 0, 3]); // the last is the running one: date, time and "so far"
    expect(narrow.labels.at(-1)!.textContent).toMatch(/^\d{1,2} \w{3}\d\d:\d\dso far$/);
    // The hover text keeps the whole date and time.
    expect(narrow.slot.getAllByRole("button", { name: /^Deployment throughput ·/ })[0].getAttribute("aria-label")).toMatch(/· \d{1,2} \w{3}.*\d\d:\d\d · /);
  } finally { narrow.slot.lifecycle.unmount(); narrow.spy.mockRestore(); }
  // A wide panel: every label fits on one line, as before.
  const wide = await render(900);
  try {
    expect(wide.labels.map((label) => label.querySelectorAll("span").length)).toEqual([0, 0, 0, 0, 0, 0, 1]);
    expect(wide.labels.every((label) => /^\d{1,2} \w{3}.*\d\d:\d\d(so far)?$/.test(label.textContent!))).toBe(true);
  } finally { wide.slot.lifecycle.unmount(); wide.spy.mockRestore(); }
});

test("the date range is a set of segments with custom dates, KPI tiles follow the section width and the detail cards share a height", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => data }, settings: {} });
  try {
    await act(async () => {});
    const tabs = within(slot.getByRole("tablist", { name: "Date range" })).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["1d", "3d", "1w", "2w", "1m", "3m", "Custom"]);
    expect(slot.queryByLabelText("From date")).toBeNull();
    pickRange(slot, "Custom");
    expect(slot.getByLabelText("From date")).toBeTruthy();
    const tile = slot.getByRole("heading", { name: "CI pass rate", level: 4 }).closest("div")!;
    expect(tile.className).not.toContain("bg-primary");
    expect(tile.parentElement!.className).toContain("@min-[40rem]:grid-cols-3");
    expect(tile.parentElement!.className).not.toContain("sm:grid-cols-3");
    expect(tile.querySelector("p.text-2xl")!.className).toContain("whitespace-nowrap");
    for (const name of ["PRs awaiting review", "Latest production deployment"]) expect(slot.getByRole("region", { name }).className).toContain("h-full");
    // One date style for points in time, with the full timestamp on hover.
    expect(slot.getByText(/^Last checked /).textContent).toMatch(/Last checked \d{1,2} \w{3}, \d\d:\d\d$/);
    expect(slot.getByText(/^Last checked /).getAttribute("title")).toBeTruthy();
  } finally { slot.lifecycle.unmount(); }
});

test("the running interval's label reads \"so far\" under its date, survives thinning and shows for an empty bucket", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const now = new Date("2026-10-20T12:00:00Z");
  const render = (repository: object) => renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [repository] }) }, settings: {} });
  const labelRow = (figure: HTMLElement) => Array.from(figure.querySelectorAll(".mt-2.grid > span"));
  // 14 daily bars: the running (last) bucket is empty, so the label is its only visible sign.
  const range = resolveRange({ days: 14 }, now);
  const dense = { ...metric, series: Array.from({ length: 14 }, (_, index) => ({ date: new Date(Date.parse(range.since) + (index + 1) * 86_400_000).toISOString(), value: index === 13 ? 0 : index + 1 })) };
  const slot = render({ ...repo, range, deployments: dense });
  try {
    const figure = await slot.findByRole("figure", { name: "Deployment throughput" });
    const labels = labelRow(figure);
    expect(labels.filter((label) => label.textContent?.endsWith("so far"))).toHaveLength(1);
    expect(labels.at(-1)!.querySelector(".text-\\[10px\\]")!.textContent).toBe("so far");
    expect(labels.at(-1)!.textContent).toMatch(/^\d{1,2} \w{3}so far$/);
  } finally { slot.lifecycle.unmount(); }
  // Today in 4-hour slots with upcoming ones: the running slot is not the last, yet it keeps its label.
  const today = resolveRange({ days: 1 }, new Date("2026-10-20T09:00:00Z"));
  const series = Array.from({ length: 6 }, (_, index) => ({ date: new Date(Date.parse(today.since) + (index + 1) * today.bucketMs).toISOString(), value: index < 3 ? index + 1 : null }));
  const day = render({ ...repo, range: today, updatedAt: today.until, deployments: { ...metric, series } });
  try {
    const figure = await day.findByRole("figure", { name: "Deployment throughput" });
    const labels = labelRow(figure);
    expect(labels.map((label) => label.textContent)).toEqual(["00:00", "04:00", "08:00so far", "12:00", "16:00", "20:00"]);
  } finally { day.lifecycle.unmount(); }
});

test("the snapshot age is followed by one line that says why the numbers may be old: a wait for the GitHub budget, the catch-up progress or what is carried", async () => {
  const until = "2026-10-20T14:20:00.000Z";
  const show = async (refresh?: object) => {
    const slot = renderSlot(app.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [{ ...repo, ...(refresh ? { refresh } : {}) }] }) }, settings: {} });
    await act(async () => {});
    return slot;
  };
  const line = (slot: Awaited<ReturnType<typeof show>>) => slot.container.querySelector("p[role=status]")?.textContent ?? null;
  let slot = await show();
  try { expect(line(slot)).toBeNull(); } finally { slot.lifecycle.unmount(); }
  slot = await show({ state: "ok", reason: null, until: null, windows: null });
  try { expect(line(slot)).toBeNull(); } finally { slot.lifecycle.unmount(); }
  slot = await show({ state: "waiting", reason: "live-headroom", until, windows: { stored: 41, total: 90 } });
  try { expect(line(slot)).toMatch(/^Waiting for GitHub budget until \d{2}:\d{2}( [AP]M)? · 41 of 90 windows$/); expect(slot.getByText(/^Last checked /)).toBeTruthy(); } finally { slot.lifecycle.unmount(); }
  slot = await show({ state: "catching-up", reason: null, until: null, windows: { stored: 41, total: 90 } });
  try { expect(line(slot)).toBe("Catching up: 41 of 90 windows"); } finally { slot.lifecycle.unmount(); }
  slot = await show({ state: "waiting", reason: "github", until: null, windows: null });
  try { expect(line(slot)).toBe("Waiting for the GitHub rate limit"); } finally { slot.lifecycle.unmount(); }
  slot = await show({ state: "degraded", reason: "deployments carried from 2026-10-11", until: null, windows: { stored: 7, total: 7 } });
  try { expect(line(slot)).toBe("Degraded: deployments carried from 2026-10-11"); } finally { slot.lifecycle.unmount(); }
});

test("timing limit saves each field for the selected workflow and event", async () => {
  localStorage.setItem("ci-dashboard:ci-filter", JSON.stringify({ "acme/widgets": { workflow: 1, event: "push" } }));
  const started = "2026-10-20T00:00:00Z";
  const ciInsights = summarizeCi([{ id: 1, workflow_id: 1, name: "CI", head_branch: "main", event: "push", conclusion: "success", created_at: started, run_started_at: started, updated_at: "2026-10-20T00:10:00Z" }], "main");
  const row = { metric: "median", minutes: null as number | null, count: 20, value: 600_000, since: null, notified: false };
  const get = vi.fn(() => ({ ...row }));
  const set = vi.fn((raw: unknown) => { const input = raw as { key: "metric" | "minutes"; value: unknown }; Object.assign(row, { [input.key]: input.value }); return input.value; });
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [{ ...repo, ciInsights, trends: trendsFor(ciInsights) }] }), timingLimit: get, "config.set": set }, settings: {} });
  try {
    const card = await slot.findByRole("region", { name: "CI run timings" });
    const input = await within(card).findByRole("textbox", { name: "Limit in minutes" });
    expect(get).toHaveBeenCalledWith({ repository: "acme/widgets", workflowId: 1, event: "push" });
    fireEvent.change(input, { target: { value: "bad" } }); fireEvent.blur(input);
    expect(within(card).getByRole("alert").textContent).toContain("positive number"); expect(set).not.toHaveBeenCalled();
    const beforeRefresh = get.mock.calls.length;
    await slot.behavior.emitRealtime("signals-changed", { repository: "acme/widgets" });
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(beforeRefresh));
    expect((input as HTMLInputElement).value).toBe("bad");
    fireEvent.change(input, { target: { value: "12" } }); fireEvent.blur(input);
    await waitFor(() => expect(set).toHaveBeenCalledWith({ repository: "acme/widgets", workflowId: 1, event: "push", key: "minutes", value: 12 }));
    await waitFor(() => expect(card.textContent).toContain("within the limit"));
    fireEvent.keyDown(within(card).getByRole("combobox", { name: "Limit metric" }), { key: "Enter" });
    const option = await within(document.body).findByRole("option", { name: "P95" });
    fireEvent.click(option);
    await waitFor(() => expect(set).toHaveBeenCalledWith({ repository: "acme/widgets", workflowId: 1, event: "push", key: "metric", value: "p95" }));
    await waitFor(() => expect(within(card).getByRole("combobox", { name: "Limit metric" }).textContent).toContain("P95"));
    fireEvent.change(input, { target: { value: "" } }); fireEvent.blur(input);
    await waitFor(() => expect(set).toHaveBeenCalledWith({ repository: "acme/widgets", workflowId: 1, event: "push", key: "minutes", value: null }));
    fireEvent.change(within(card).getByRole("combobox", { name: "Timing workflow" }), { target: { value: "all" } });
    expect(within(card).getByText("Select a workflow and event to set a timing limit.")).toBeTruthy();
  } finally { slot.lifecycle.unmount(); }
});

test("timing limit keeps the new workflow intact when an earlier save finishes", async () => {
  localStorage.setItem("ci-dashboard:ci-filter", JSON.stringify({ "acme/widgets": { workflow: 1, event: "push" } }));
  const started = "2026-10-20T00:00:00Z";
  const ciInsights = summarizeCi([1, 2].map((id) => ({ id, workflow_id: id, name: `Workflow ${id}`, head_branch: "main", event: "push", conclusion: "success", created_at: started, run_started_at: started, updated_at: `2026-10-20T00:${id === 1 ? "10" : "05"}:00Z` })), "main");
  let finish!: (value: number) => void;
  const save = vi.fn(() => new Promise<number>((resolve) => { finish = resolve; }));
  const get = vi.fn((raw: unknown) => ({ metric: "median", minutes: (raw as { workflowId: number }).workflowId === 1 ? 12 : 25, count: 20, value: 300_000, since: null, notified: false }));
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [{ ...repo, ciInsights, trends: trendsFor(ciInsights) }] }), timingLimit: get, "config.set": save }, settings: {} });
  try {
    const card = await slot.findByRole("region", { name: "CI run timings" });
    const input = await within(card).findByRole("textbox", { name: "Limit in minutes" });
    fireEvent.change(input, { target: { value: "15" } }); fireEvent.blur(input);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    fireEvent.change(within(card).getByRole("combobox", { name: "Timing workflow" }), { target: { value: "2" } });
    await waitFor(() => expect((within(card).getByRole("textbox", { name: "Limit in minutes" }) as HTMLInputElement).value).toBe("25"));
    await act(async () => finish(15));
    expect((within(card).getByRole("textbox", { name: "Limit in minutes" }) as HTMLInputElement).value).toBe("25");
  } finally { slot.lifecycle.unmount(); }
});

test("timing limit clears a failed read after a successful refresh without clearing input errors", async () => {
  localStorage.setItem("ci-dashboard:ci-filter", JSON.stringify({ "acme/widgets": { workflow: 1, event: "push" } }));
  const started = "2026-10-20T00:00:00Z";
  const ciInsights = summarizeCi([{ id: 1, workflow_id: 1, name: "CI", head_branch: "main", event: "push", conclusion: "success", created_at: started, run_started_at: started, updated_at: "2026-10-20T00:10:00Z" }], "main");
  let fails = true;
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [{ ...repo, ciInsights, trends: trendsFor(ciInsights) }] }), timingLimit: () => { if (fails) throw new Error("offline"); return { metric: "median", minutes: 12, count: 20, value: 600_000, since: null, notified: false }; } }, settings: {} });
  try {
    const card = await slot.findByRole("region", { name: "CI run timings" });
    await waitFor(() => expect(card.textContent).toContain("Could not load the timing limit."));
    fails = false;
    await slot.behavior.emitRealtime("signals-changed", { repository: "acme/widgets" });
    const input = await within(card).findByRole("textbox", { name: "Limit in minutes" });
    expect(card.textContent).not.toContain("Could not load the timing limit.");
    expect(input.className).toContain("h-8");
    fails = true;
    await slot.behavior.emitRealtime("signals-changed", { repository: "acme/widgets" });
    await waitFor(() => expect(card.textContent).toContain("Could not load the timing limit."));
    fails = false;
    await slot.behavior.emitRealtime("signals-changed", { repository: "acme/widgets" });
    await waitFor(() => expect(card.textContent).not.toContain("Could not load the timing limit."));
    fireEvent.change(input, { target: { value: "bad" } }); fireEvent.blur(input);
    await slot.behavior.emitRealtime("signals-changed", { repository: "acme/widgets" });
    await waitFor(() => expect(card.textContent).toContain("Enter a positive number"));
  } finally { slot.lifecycle.unmount(); }
});


test("timing limit matches normal and breached status and highlights only its metric", async () => {
  localStorage.setItem("ci-dashboard:ci-filter", JSON.stringify({ "acme/widgets": { workflow: 1, event: "push" } }));
  const started = "2026-10-20T00:00:00Z";
  const ciInsights = summarizeCi([{ id: 1, workflow_id: 1, name: "CI", head_branch: "main", event: "push", conclusion: "success", created_at: started, run_started_at: started, updated_at: "2026-10-20T00:10:00Z" }], "main");
  const since = "2026-10-20T01:40:00Z";
  const status = { metric: "median", minutes: 12, count: 20, value: 10 * 60_000, since: null as string | null, notified: false };
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [{ ...repo, ciInsights, trends: trendsFor(ciInsights) }] }), timingLimit: () => ({ ...status }) }, settings: {} });
  try {
    const card = await slot.findByRole("region", { name: "CI run timings" });
    await waitFor(() => expect(card.textContent).toContain("Now 10m 0s, within the limit."));
    const figure = (name: string) => within(card).getByText(name, { selector: "dt" }).nextElementSibling!;
    expect(figure("Median").className).not.toContain("text-warning-text");
    Object.assign(status, { value: 14 * 60_000 + 2000, since, notified: true });
    await slot.behavior.emitRealtime("signals-changed", { repository: "acme/widgets" });
    await waitFor(() => expect(card.textContent).toContain(`Now 14m 2s, over the limit since ${timingDate(since)}. The manager was notified.`));
    expect(figure("Median").className).toContain("text-warning-text");
    expect(figure("P95").className).not.toContain("text-warning-text");
    expect(card.textContent).toContain("of the last 20 runs is over");
  } finally { slot.lifecycle.unmount(); }
});

test("slow CI health detail shows the value, limit and start time", async () => {
  const since = "2026-10-20T01:40:00Z";
  const item = problem("slow_ci:example", "warning", 5, { since, what: "Median of the last 20 runs is 14m 2s, the limit is 12m." });
  const slot = healthSlot(withProblems([item]), failingMain(), await freshPanels());
  try {
    expect(await slot.findByText(`Median of the last 20 runs is 14m 2s, the limit is 12m. Since ${timingDate(since)}.`)).toBeTruthy();
  } finally { slot.lifecycle.unmount(); }
});

test("a settled CI failure keeps the matching charts and workflow details visible", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const ciInsights = summarizeCi([{ id: 1, workflow_id: 42, name: "Unit tests", head_branch: "main", event: "push", conclusion: "success", created_at: "2026-10-20T01:00:00Z", run_started_at: "2026-10-20T01:00:00Z", updated_at: "2026-10-20T01:02:00Z" }], "main");
  const good = { ...repo, ciInsights, trends: trendsFor(ciInsights) };
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [good] }) }, settings: {} });
  try {
    await slot.findByRole("figure", { name: "CI pass rate over time" });
    const failed = { ...good, ci: { ...metric, value: null, series: null, error: "GitHub unavailable" }, ciOutcomes: null, ciInsights: null, trends: {}, pending: [] };
    await slot.behavior.emitRealtime("metrics-progress", { selection: JSON.stringify({ days: 7 }), startedAt: 1, metrics: failed });
    expect(slot.getByRole("figure", { name: "CI pass rate over time" })).toBeTruthy();
    expect(slot.getByRole("list", { name: "Workflow timings" }).textContent).toContain("Unit tests");
    expect(slot.getAllByText("GitHub unavailable").length).toBeGreaterThan(0);
    await slot.behavior.emitRealtime("metrics-progress", { selection: JSON.stringify({ days: 30 }), startedAt: 2, metrics: { ...failed, ci: { ...failed.ci, error: "wrong range" } } });
    expect(slot.queryByText("wrong range")).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test("the CI chart reaches completed runs added after the verified read; the other charts keep its end", async () => {
  vi.resetModules();
  const isolated = await loadPluginApp(() => import("./app"));
  const range = resolveRange({ days: 1 }, new Date("2026-10-20T11:58:00Z"));
  const series = Array.from({ length: 6 }, (_, index) => ({ date: new Date(Date.parse(range.since) + (index + 1) * range.bucketMs).toISOString(), value: index === 3 ? 100 : null }));
  const today = { ...repo, range, ciRange: { ...range, until: "2026-10-20T12:01:00.000Z" }, ci: { ...metric, series }, deployments: { ...metric, series } };
  const slot = renderSlot(isolated.navPanels[0], { subPath: "" }, { rpc: { snapshot: () => null, metrics: () => ({ ...data, repositories: [today] }) }, settings: {} });
  try {
    const bucket = async (title: string) => await slot.findByRole("button", { name: new RegExp(`^${title} · 12:00`) }) as HTMLButtonElement;
    expect((await bucket("CI pass rate over time")).disabled).toBe(false);
    expect((await bucket("Deployment throughput")).disabled).toBe(true);
  } finally { slot.lifecycle.unmount(); }
});
