// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { Cost } from "./contract";
import { buildChart, spread, tipOrder } from "./components/series";
import { pickColumn, pickSegment } from "./components/usage-chart";
import { accountName, bucketLabel, fmtCost, fmtPlan, fmtSpan, fmtTokens, fmtUsd, parseSubPath, toSubPath } from "./components/format";
import { delta } from "./components/kpis";
import { DICTIONARIES, makeT, translate, type Lang } from "./components/i18n";

// jsdom has no scrollIntoView; the host Select calls it on open.
Element.prototype.scrollIntoView ??= () => {};

// Remembered view choices (range, metric, widget time mode) must not leak from one test into the next.
afterEach(() => { cleanup(); localStorage.removeItem("tokenomos:range"); localStorage.removeItem("tokenomos:metric"); localStorage.removeItem("tokenomos:footer:time"); });

const cost = (usd: number | null, freshIn = 1000, cacheRead = 8000, output = 500, flags: Partial<Cost> = {}): Cost => ({
  usd, tokens: { freshIn, cacheRead, cacheWrite: 200, output }, estimated: false, partial: false, ...flags,
});
const COUNTS = { day: 24, week: 7, month: 30, "3m": 13 } as const;
const HOUR = 3_600_000;
const STEP = { day: HOUR, week: 24 * HOUR, month: 24 * HOUR, "3m": 7 * 24 * HOUR } as const;

type Input = { range: keyof typeof COUNTS; by: "provider" | "model"; projectId?: string };
// Mon 09:00 is busy in calls, Sun 09:00 in dollars, Wed 14:00 in tokens; weekdays count from Monday = 0.
const HEAT = [
  { weekday: 0, hour: 9, usd: 20, tokens: 1_000_000, calls: 50 },
  { weekday: 6, hour: 9, usd: 277, tokens: 5_000_000, calls: 40 },
  { weekday: 2, hour: 14, usd: 5, tokens: 9_000_000, calls: 900 },
];
const kpis = (over: Record<string, unknown> = {}) => ({
  spendUsd: 12.4, spendPrevUsd: 10, tokens: 94_000_000, tokensPrev: 80_000_000, calls: 1234, callsPrev: 1000, threads: 37,
  medianThreadUsd: 0.42, perCallUsd: 0.01, cacheHitRate: 0.87, estimated: true, partial: false, ...over,
});

function summary({ range, by }: Input, over: Record<string, unknown> = {}) {
  const from = Date.UTC(2026, 10, 1);
  const keys = by === "provider" ? ["claude-code", "codex"] : ["claude-opus-4", "gpt-5", "qwen3", "m4", "m5", "m6"];
  return {
    range, from, to: from + COUNTS[range] * STEP[range],
    buckets: Array.from({ length: COUNTS[range] }, (_, i) => ({ start: from + i * STEP[range], series: Object.fromEntries(keys.map((k, j) => [k, { ...cost(i + j + 1), calls: i + j + 1 }])) })),
    totals: cost(12.4, 5_000_000, 87_000_000, 2_000_000, { estimated: true }),
    previous: cost(10),
    cacheReadShare: 0.87,
    kpis: kpis(),
    mix: {
      rows: [
        { component: "freshIn", tokens: 5_000_000, usd: 25, usdPerMTok: 5 },
        { component: "cacheWrite", tokens: 1_000_000, usd: 6.25, usdPerMTok: 6.25 },
        { component: "cacheRead", tokens: 87_000_000, usd: 43.5, usdPerMTok: 0.5 },
        { component: "output", tokens: 2_000_000, usd: 50, usdPerMTok: 25 },
      ],
      reasoningTokens: 400_000,
    },
    heatmap: { cells: HEAT, busiest: HEAT[1] },
    breakdown: keys.map((k) => ({ key: k, label: k === "claude-code" ? "Claude Code" : k, provider: k.startsWith("gpt") || k === "codex" ? "codex" : "claude-code", cost: cost(3), calls: 42 })),
    compactionSavings: { usd: 1.5, tokens: 340_000, partial: true, excludesOwnCost: true },
    compactions: [compaction],
    localSavings: { usd: 0.8, tokens: 1_200_000, partial: false, excludesOwnCost: false, referenceModel: "claude-sonnet-4" },
    ...over,
  };
}

const thread = (id: string) => ({ threadId: id, title: `Thread ${id}`, projectId: "p", provider: "codex", own: cost(1.25), total: cost(2.5), calls: 321, tokens: 4_500_000, rangeCost: cost(1.75), model: "gpt-5", projectName: "Atlas", childCount: 3 });
const compaction = {
  id: "c1", threadId: "t9", title: "Compacted thread", at: Date.UTC(2026, 10, 3, 12), beforeTokens: 900_000, afterTokens: 120_000, origin: "idle-compact" as const,
  saving: { usd: -0.05, tokens: 780_000, partial: true, excludesOwnCost: true },
};


/** Expected texts per UI language; number formats follow the locale (en-US vs ru-RU). */
const L = {
  en: {
    spend: "Spend (API equivalent)", money: "~$12.40", cacheHit: "Cache hit rate", pct87: "87%", delta: "+24% vs previous period",
    median: "Median thread", medianValue: "$0.42", perCall: "$0.01 per call", footnote: "~ includes list-price estimates", tokensDelta: "+18% vs previous period", callsDelta: "+23% vs previous period",
    allProjects: "All projects", projectLabel: "Project", local: "Local models", legendLabel: "Legend", metrics: ["Cost", "Tokens", "Calls"], calls: "Calls", callsUnit: "Interval (calls)",
    mixTitle: "Token mix", mixSub: "where tokens go vs where money goes", mixHead: ["Component", "Tokens", "%", "Cost", "%", "$/1M"], mixRows: ["Input", "Cache write", "Cache read", "Output"], reasoning: "↳ reasoning tokens",
    activity: "Activity by hour", busiestCost: "busiest: Sun 09:00, ~$277.00", busiestCalls: "busiest: Wed 14:00, 900 calls", tip: "~$277.00 · 5M tok. · 40 calls", wk: "Mon", children: "3 child threads",
    threadHead: ["Thread", "Calls", "Tokens", "Last 7 days", "Total"], threadSub: "Atlas · gpt-5 · Codex · 3 child threads", threadNums: ["321", "4.5M", "$1.75", "$2.50"],
    compaction: "Compaction ~", saving: "~$1.50", ownCost: "excludes the cost of the compaction itself", noPrevious: "no data for the previous period",
    noPrice: "no price", table: "Table", tabs: ["Day", "Week", "Month", "3 months", "Cost", "Tokens", "Calls", "By provider", "By model"],
    more: "More", cost: "(cost)", netCost: "−~$0.05", partial: "partial", month: "Month", byModel: "By model",
    sourceName: "Claude Code (files)", rows: "1,234", degraded: /Degraded threads: 2/, save: "Save", reset: "Reset", prune: "Clear old data", input: "claude-opus-4: Input",
  },
  ru: {
    spend: "Расход (API-эквивалент)", money: "~$12,40", cacheHit: "Попадание в кэш", pct87: "87 %", delta: "+24 % к прошлому периоду",
    median: "Медианный тред", medianValue: "$0,42", perCall: "$0,01 за вызов", footnote: "~ включает оценки по прайс-листу", tokensDelta: "+18 % к прошлому периоду", callsDelta: "+23 % к прошлому периоду",
    allProjects: "Все проекты", projectLabel: "Проект", local: "Локальные модели", legendLabel: "Легенда", metrics: ["Расход", "Токены", "Вызовы"], calls: "Вызовы", callsUnit: "Интервал (вызовы)",
    mixTitle: "Структура токенов", mixSub: "куда уходят токены и куда — деньги", mixHead: ["Компонент", "Токены", "%", "Стоимость", "%", "$/1 млн"], mixRows: ["Вход", "Запись кэша", "Чтение кэша", "Выход"], reasoning: "↳ токены рассуждений",
    activity: "Активность по часам", busiestCost: "пик: вс 09:00, ~$277,00", busiestCalls: "пик: ср 14:00, 900 вызовов", tip: "~$277,00 · 5M ток. · 40 вызовов", wk: "пн", children: "3 дочерних треда",
    threadHead: ["Тред", "Вызовы", "Токены", "Последние 7 дней", "Всего"], threadSub: "Atlas · gpt-5 · Codex · 3 дочерних треда", threadNums: ["321", "4,5M", "$1,75", "$2,50"],
    compaction: "Компакция ~", saving: "~$1,50", ownCost: "без учёта стоимости самой компакции", noPrevious: "нет данных за прошлый период",
    noPrice: "нет цены", table: "Таблица", tabs: ["День", "Неделя", "Месяц", "3 месяца", "Расход", "Токены", "Вызовы", "По провайдерам", "По моделям"],
    more: "Ещё", cost: "затраты", netCost: "−~$0,05", partial: "частично", month: "Месяц", byModel: "По моделям",
    sourceName: "Claude Code (файлы)", rows: "1 234", degraded: /Деградировавших тредов: 2/, save: "Сохранить", reset: "Сбросить", prune: "Очистить старые данные", input: "claude-opus-4: Вход",
  },
} as const;
const LANGS = ["en", "ru"] as const;
const norm = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ");
const settingsFor = (lang: Lang) => (lang === "ru" ? { language: "ru" } : undefined); // English is the default

function handlers(over: Record<string, (input: any) => unknown> = {}): Record<string, (input: any) => unknown> {
  return {
    summary: (i: Input) => summary(i),
    topThreads: (i: { offset: number }) => (i.offset === 0 ? { items: Array.from({ length: 50 }, (_, n) => thread(`t${n}`)), hasMore: true } : { items: [thread("t-next")], hasMore: false }),
    ...over,
  };
}

async function page(subPath = "week/provider", over: Record<string, (input: any) => unknown> = {}, lang: Lang = "en", settings: Record<string, string> = {}) {
  const app = await loadPluginApp(() => import("./app"));
  const slot = renderSlot(app.navPanels[0]!, { subPath }, { rpc: handlers(over), settings: { ...settingsFor(lang), ...settings } });
  return { app, slot };
}

const usageDay = (usd: Record<string, number>, i: number) => ({ start: Date.UTC(2026, 10, 1) + i * STEP.week, series: Object.fromEntries(Object.entries(usd).map(([k, v]) => [k, { ...cost(v), calls: 1 }])) });
// Over the range opus leads Claude Code. On the second day sonnet beats opus, Claude's Other beats both, and Codex leads;
// the third day has no Codex.
function reordered() {
  return {
    ...summary({ range: "week", by: "model" }),
    buckets: [
      usageDay({ "claude-opus-4": 1000, "claude-sonnet-4": 1, "other:claude-code": 1, "gpt-5": 1 }, 0),
      usageDay({ "claude-opus-4": 50, "claude-sonnet-4": 60, "other:claude-code": 100, "gpt-5": 500 }, 1),
      usageDay({ "claude-opus-4": 5, "claude-sonnet-4": 7 }, 2),
    ],
    breakdown: ["claude-opus-4", "claude-sonnet-4", "other:claude-code", "gpt-5"].map((k) => ({ key: k, label: k, provider: k === "gpt-5" ? "codex" : "claude-code", cost: cost(1), calls: 1 })),
  };
}

describe("registration", () => {
  it("registers the page and the settings section", async () => {
    const app = await loadPluginApp(() => import("./app"));
    expect(app.navPanels[0]).toMatchObject({ id: "tokenomos", path: "tokenomos", title: "Tokenomos" });
    expect(app.settingsSections?.[0]).toMatchObject({ id: "tokenomos-settings", title: "Tokenomos" });
  });
});

describe.each(LANGS)("sidebar footer limits (%s)", (lang) => {
  it("lists each window with its forecast and the account's heavy share", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const item = app.experimentalSidebarFooterItems.find((i) => i.id === "limits")!;
    expect(item).toMatchObject({ kind: "disclosure", icon: "tokenomos/mark" });
    const now = Date.now(), H = 3_600_000;
    const win = (over: Record<string, unknown>) => ({ id: "w", label: "Weekly limit", kind: "weekly", model: null, usedPercent: 13, resetsAt: now + 157.5 * H, startsAt: now - 11 * H,
      elapsedShare: 0.06, forecastPercent: 200, runsOutAt: now + 71.5 * H, usage: { heavy: { usd: 84, calls: 2 }, other: { usd: 16, calls: 1 }, heavyShare: 0.84, usdPerPercent: 23, partial: false }, ...over });
    const limits = () => ({ heavyModels: ["opus"], heavyTarget: 0.5, accounts: [
      { providerId: "claude-code", label: "Claude Code", plan: "Ultra", status: "ok", message: null, observedAt: 1,
        windows: [win({}), win({ id: "f", label: "Fable", model: "fable", usedPercent: 0, forecastPercent: 0, runsOutAt: null, usage: null })] },
      { providerId: "codex", label: "Codex", plan: "Pro", status: "ok", message: null, observedAt: 1, windows: [win({ id: "c", usedPercent: 100, runsOutAt: now, resetsAt: now + 46.5 * H, usage: null })] },
    ] });
    const slot = renderSlot(item as never, { dismiss: () => {} }, { rpc: { limits }, settings: settingsFor(lang) });
    // A row reads as label, percent and the time it shows (the reserved-width copies are hidden).
    const rows = (await slot.findAllByRole("meter")).map((m) => { const li = m.closest("li")!; return norm(li.firstElementChild) + norm(li.children[2]!) + norm(li.querySelector("[data-time]")); });
    expect(rows).toEqual(lang === "en"
      ? ["7d13%out in 2 d 23 h", "7d · Fable0%6 d 13 h", "7d100%1 d 22 h"]
      : ["7d13 %хватит на 2 д 23 ч", "7d · Fable0 %6 д 13 ч", "7d100 %1 д 22 ч"]);
    // Each row switches on its own, and the choice is remembered per row.
    const times = () => slot.getAllByRole("meter").map((m) => m.closest("li")!.querySelector("[data-time]")!.textContent);
    const button = (i: number) => slot.getAllByRole("meter")[i]!.closest("li")!.querySelector("button")!;
    fireEvent.click(button(0));
    expect(times()).toEqual(lang === "en" ? ["6 d 13 h", "6 d 13 h", "1 d 22 h"] : ["6 д 13 ч", "6 д 13 ч", "1 д 22 ч"]);
    expect(JSON.parse(localStorage.getItem("tokenomos:footer:time")!)).toEqual({ "claude-code:w": "reset" });
    fireEvent.click(button(0));
    expect(times()[0]).toMatch(lang === "en" ? /^out in/ : /^хватит на/);
    // A row with no forecast says it is fine for a moment, alone, then shows its reset again.
    fireEvent.click(button(1));
    expect(times()[1]).not.toMatch(/\d/);
    expect(times()[0]).toMatch(lang === "en" ? /^out in/ : /^хватит на/);
    await waitFor(() => expect(times()[1]).toBe(lang === "en" ? "6 d 13 h" : "6 д 13 ч"), { timeout: 4000 });
    fireEvent.click(button(1));
    expect(times()[1]).not.toMatch(/\d/);
    fireEvent.click(button(1)); // a second click does not wait for the timer
    expect(times()[1]).toBe(lang === "en" ? "6 d 13 h" : "6 д 13 ч");
    localStorage.removeItem("tokenomos:footer:time");

    // The heavy share lives in the row's hover hint, next to the time tick explained.
    fireEvent.pointerMove(slot.getAllByRole("meter")[0]!.closest("li")!, { pointerType: "mouse" });
    const tip = norm(await slot.findByRole("tooltip"));
    expect(tip).toContain(lang === "en" ? "Heavy models: 84%" : "Тяжёлые модели: 84 %");
    expect(tip).toContain(lang === "en" ? "Usage runs ahead of time" : "Расход идёт быстрее времени");
    expect(tip).toContain(lang === "en" ? "(target under 50%)" : "(цель — меньше 50 %)");
  });

  it("shows a pool's rows while folded and only its subscriptions once unfolded", async () => {
    localStorage.removeItem("tokenomos:section:footer-pool:claude-code"); // the fold state is remembered per browser
    const app = await loadPluginApp(() => import("./app"));
    const item = app.experimentalSidebarFooterItems.find((i) => i.id === "limits")!;
    const now = Date.now(), H = 3_600_000;
    const win = (id: string) => ({ id, label: "Weekly limit", kind: "weekly", model: null, usedPercent: 10, resetsAt: now + 100 * H, startsAt: now - 68 * H,
      elapsedShare: 0.4, forecastPercent: 25, runsOutAt: null, usage: null });
    const acc = (providerId: string, label: string, plan: string, id: string) => ({ providerId, label, plan, status: "ok", message: null, observedAt: 1, windows: [win(id)] });
    const limits = () => ({ heavyModels: [], heavyTarget: null, accounts: [
      acc("claude-code", "Work", "Max", "a"), acc("claude-code", "Home", "Pro", "b"), acc("antigravity", "Antigravity", "", "g"),
    ] });
    const slot = renderSlot(item as never, { dismiss: () => {} }, { rpc: { limits }, settings: settingsFor(lang) });
    await slot.findAllByRole("meter");
    const meters = () => slot.getAllByRole("meter").length;
    const toggle = slot.getByRole("button", { name: lang === "en" ? "Subscriptions (2)" : "Подписки (2)" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(meters()).toBe(2); // the pooled 7d row and Antigravity's own
    expect(slot.queryByText("Max")).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(meters()).toBe(3); // each subscription's 7d and Antigravity's; the pooled row is gone
    expect(slot.getByText("Max")).toBeTruthy();
    expect(slot.getByText("Pro")).toBeTruthy();
    fireEvent.click(toggle);
    expect(meters()).toBe(2);
  });

  it("drops the target from the hint when the user turned it off", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const item = app.experimentalSidebarFooterItems.find((i) => i.id === "limits")!;
    const usage = { heavy: { usd: 84, calls: 2 }, other: { usd: 16, calls: 1 }, heavyShare: 0.84, usdPerPercent: 23, partial: false };
    const limits = () => ({ heavyModels: ["opus"], heavyTarget: null, accounts: [{ providerId: "claude-code", label: "Claude Code", plan: null, status: "ok", message: null, observedAt: 1,
      windows: [{ id: "w", label: "Weekly limit", kind: "weekly", model: null, usedPercent: 13, resetsAt: Date.now() + 9e7, startsAt: 0, elapsedShare: 0.5, forecastPercent: 26, runsOutAt: null, usage }] }] });
    const slot = renderSlot(item as never, { dismiss: () => {} }, { rpc: { limits }, settings: settingsFor(lang) });
    fireEvent.pointerMove((await slot.findByRole("meter")).closest("li")!, { pointerType: "mouse" });
    const tip = await slot.findByRole("tooltip");
    expect(norm(tip)).toContain(lang === "en" ? "Heavy models: 84%" : "Тяжёлые модели: 84 %");
    expect(norm(tip)).not.toMatch(lang === "en" ? /target/ : /цель/);
    expect(within(tip).getByText(/84/).getAttribute("style")).toBeNull(); // no orange without a target
  });
});

describe.each(LANGS)("page (%s)", (lang) => {
  const x = L[lang];
  const open = (subPath = "week/provider", over: Record<string, (input: any) => unknown> = {}) => page(subPath, over, lang);

  it("opens Other members by keyboard and touch, in the chosen language", async () => {
    const data = reordered();
    const other = data.breakdown.find(b => b.key === "other:claude-code")!;
    Object.assign(other, { members: [
      { model: "small-model", cost: cost(0.25), calls: 2 },
      { model: "unknown-model", cost: { ...cost(null), partial: true }, calls: 1 },
    ] });
    const { slot } = await open("week/model", { summary: () => data });
    const button = await slot.findByRole("button", { name: lang === "en" ? /Other/ : /Другое/ });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(button.className).toContain("min-h-6");
    expect(button.className).toContain("py-1");
    expect(slot.queryByText(/unknown-model:/)).toBeNull();
    button.focus();
    const user = userEvent.setup();
    await user.keyboard("{Enter}");
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(slot.getByText(lang === "en" ? /unknown-model: Unknown cost/ : /unknown-model: Стоимость неизвестна/)).toBeTruthy();
    expect(slot.getByText(lang === "en" ? /small-model: \$0.25/ : /small-model: \$0,25/)).toBeTruthy();
    await user.keyboard(" ");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    await user.pointer([{keys:"[TouchA>]", target:button}, {keys:"[/TouchA]"}]);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(slot.getByRole("list", { name: lang === "en" ? "Models in Other" : "Модели в разделе Другое" })).toBeTruthy();
  });

  it("starts with the range tabs and shows no limits when no plugin reports them", async () => {
    const { slot } = await open("week/provider", { limits: () => ({ heavyModels: ["opus"], heavyTarget: 0.5, accounts: [] }) });
    await slot.findByText(x.money);
    expect(slot.getAllByRole("tab")[2]!.textContent).toBe(x.tabs[0]);
    await waitFor(() => expect(slot.inspection.rpcCalls.some((c) => c.method === "limits")).toBe(true));
    expect(slot.queryByRole("meter")).toBeNull();
  });

  it("shows each limit window with its pace and the heavy-model share of its cost", async () => {
    localStorage.clear();
    const part = (usd: number, calls: number) => ({ usd, calls });
    const win = (over: Record<string, unknown>) => ({
      id: "0:Weekly", label: "Weekly limit", kind: "weekly", model: null, usedPercent: 40, resetsAt: Date.UTC(2026, 10, 25), startsAt: Date.UTC(2026, 10, 18),
      elapsedShare: 0.25, forecastPercent: 160, runsOutAt: Date.UTC(2026, 10, 22), usage: { heavy: part(60, 10), other: part(40, 30), heavyShare: 0.6, usdPerPercent: 2.5, partial: false }, ...over,
    });
    const { slot } = await open("week/provider", { limits: () => ({ heavyModels: ["opus"], heavyTarget: 0.5, accounts: [
      { providerId: "claude-code", label: "Claude Code", plan: "Max", status: "ok", message: null, observedAt: 1, windows: [win({})] },
      { providerId: "codex", label: "Codex", plan: null, status: "ok", message: "timeout", observedAt: Date.UTC(2026, 10, 18, 9), stale: true, windows: [win({ id: "c", label: "Codex week", usedPercent: 100, runsOutAt: 1, usage: null })] },
      { providerId: "antigravity", label: "Antigravity", plan: null, status: "unauthenticated", message: null, observedAt: null, windows: [] },
    ] }) });
    const meters = await slot.findAllByRole("meter");
    expect(meters).toHaveLength(2);
    expect(meters[0]!.getAttribute("aria-valuenow")).toBe("40");
    expect(within(meters[0]!).getByRole("img").getAttribute("aria-label")!.replace(/\s/g, " ")).toContain(lang === "en" ? "25% of the window has passed. Usage runs ahead of time" : "прошло 25 % окна. Расход идёт быстрее времени");
    const claude = norm(meters[0]!.closest("li"));
    expect(claude).toContain(lang === "en" ? "Heavy models60%of cost25% of calls" : "Тяжёлые модели60 %стоимости25 % вызовов");
    // 40% used at a quarter of the window projects 160% at reset: far ahead, so the bar is red.
    expect((meters[0]!.firstElementChild as HTMLElement).style.background).toContain("destructive");
    expect(claude).toContain(lang === "en" ? "Runs out in ~" : "Закончится через ~");
    expect(norm(meters[1]!.closest("li"))).toContain(lang === "en" ? "Limit exhausted" : "Лимит исчерпан");
    expect(within(meters[1]!).queryByRole("img")).toBeNull(); // nothing to forecast once exhausted: no pace tick
    expect(slot.queryByText(lang === "en" ? /^data from / : /^данные на /)).toBeNull(); // a failed source shows its last numbers unmarked
    expect(slot.getByText(lang === "en" ? "no data: unauthenticated" : "нет данных: unauthenticated")).toBeTruthy();
  });

  it("renders KPI tiles with the cache-read share and estimated money", async () => {
    const { slot } = await open();
    expect(await slot.findByText(x.money)).toBeTruthy();
    expect(norm((await slot.findByText(x.cacheHit)).parentElement)).toContain(x.pct87);
    expect(norm(slot.getByText(x.median).parentElement)).toContain(`${x.medianValue}${x.perCall}`);
    expect(norm(slot.getByText(x.footnote))).toBe(x.footnote);
    expect(slot.getByText(x.delta)).toBeTruthy();
    expect(slot.getByText(x.tokensDelta)).toBeTruthy();
    expect(slot.getByText(x.callsDelta)).toBeTruthy();
    expect(slot.getByText(x.compaction)).toBeTruthy();
    expect(slot.getByText(x.saving)).toBeTruthy();
    expect(slot.getByText("vs claude-sonnet-4")).toBeTruthy();
    expect(slot.getAllByText(x.ownCost).length).toBeGreaterThan(0);
  });

  it("says there is no previous period when previous is null", async () => {
    const { slot } = await open("week/provider", { summary: (i: Input) => summary(i, { previous: null }) });
    expect(await slot.findByText(x.noPrevious)).toBeTruthy();
  });

  it("shows tokens only and the no-price text when usd is null", async () => {
    const { slot } = await open("week/provider", { summary: (i: Input) => summary(i, { totals: cost(null), previous: null, kpis: kpis({ spendUsd: null, medianThreadUsd: null, perCallUsd: null }) }) });
    const tile = (await slot.findByText(x.spend)).parentElement!;
    expect(norm(tile)).toContain(x.noPrice);
    expect(norm(tile)).not.toContain("$");
  });

  it("leaves local models and their saving out of the usage chart; the savings card covers them", async () => {
    const { slot } = await open("week/provider", { summary: (i: Input) => { const s = summary(i) as { buckets: { localSavedUsd?: number }[] }; s.buckets[2]!.localSavedUsd = 1.5; (s.buckets[2] as unknown as { series: Record<string, unknown> }).series["local-models"] = { ...cost(5), calls: 3 }; return s; } });
    await slot.findByText(x.money);
    const legend = slot.getByRole("list", { name: x.legendLabel }).textContent!;
    expect(legend).not.toContain(x.local);
    fireEvent.click(slot.getByRole("button", { name: x.table }));
    const table = (await slot.findAllByRole("table"))[0]!;
    expect(within(table).getAllByRole("columnheader").map((h) => h.textContent)).not.toContain(x.local);
    expect(within(table).getAllByRole("columnheader").at(-1)!.textContent).toBe(lang === "en" ? "Total" : "Всего");
  });

  it("switches the metric: the chart table follows Cost / Tokens / Calls", async () => {
    const { slot } = await open();
    await slot.findByText(x.money);
    expect(slot.getAllByRole("tab").filter((t) => t.getAttribute("aria-selected") === "true").map((t) => t.textContent)).toContain(x.metrics[0]);
    fireEvent.mouseDown(slot.getByRole("tab", { name: x.metrics[2] }), { button: 0 });
    fireEvent.click(slot.getByRole("button", { name: x.table }));
    expect(norm((await slot.findAllByRole("table"))[0]!.querySelector("th"))).toBe(x.callsUnit);
  });

  it("lists the projects and keeps the chosen one in the URL and the requests", async () => {
    const { slot } = await open("week/model/p1", { projects: () => ({ items: [{ projectId: "p1", name: "Atlas" }, { projectId: "p2", name: "Borealis" }] }) });
    const trigger = await slot.findByRole("combobox", { name: x.projectLabel });
    await waitFor(() => expect(trigger.textContent).toBe("Atlas"));
    await waitFor(() => expect(slot.inspection.rpcCalls.filter((c) => ["summary", "topThreads"].includes(c.method)).every((c) => (c.input as { projectId?: string }).projectId === "p1")).toBe(true));
    const pick = async (name: string) => {
      fireEvent.keyDown(trigger, { key: "Enter" });
      fireEvent.keyDown(await within(document.body).findByRole("option", { name }), { key: "Enter" });
    };
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(within(document.body).getAllByRole("option").map((o) => o.textContent)).toEqual([x.allProjects, "Atlas", "Borealis"]);
    fireEvent.keyDown(document.activeElement ?? trigger, { key: "Escape" });
    await pick("Borealis");
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toPluginPanel", options: { subPath: "week/model/p2", replace: true } });
    await pick(x.allProjects);
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ options: { subPath: "week/model", replace: true } });
  });

  it("explains the token mix: bars for tokens and cost, a table with a reasoning row", async () => {
    const { slot } = await open();
    const card = (await slot.findByText(x.mixTitle)).closest("div.rounded-lg") as HTMLElement;
    expect(norm(card)).toContain(x.mixSub);
    expect(within(card).getAllByRole("img").length).toBe(2);
    const table = within(card).getByRole("table");
    expect(within(table).getAllByRole("columnheader").map((h) => norm(h))).toEqual(x.mixHead);
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((row) => norm(row.querySelector("td")))).toEqual([...x.mixRows, x.reasoning].map((n) => n.trim()));
    expect(norm(rows[2]!)).toContain("87M");
    expect(norm(rows[2]!)).toContain(lang === "en" ? "$0.50" : "$0,50"); // $ per 1M for cache read
  });

  it("draws the activity heatmap, names the busiest hour and follows the metric", async () => {
    const { slot } = await open();
    const header = (await slot.findByText(x.activity)).parentElement!;
    expect(norm(header)).toContain(x.busiestCost);
    const grid = slot.getByRole("grid");
    expect(within(grid).getAllByRole("row")).toHaveLength(7);
    expect(within(grid).getAllByRole("gridcell")).toHaveLength(7 * 24);
    // Week rows start at the range's first local weekday, so Sunday's row index follows the test timezone.
    const first = (new Date(Date.UTC(2026, 10, 1)).getDay() + 6) % 7;
    const cell = within(grid).getAllByRole("gridcell")[((6 - first + 7) % 7) * 24 + 9]!;
    expect(cell.getAttribute("data-level")).toBe("4"); // the busiest cell is the strongest tint
    fireEvent.pointerEnter(cell);
    expect(norm(slot.getByRole("tooltip"))).toContain(x.tip);
    fireEvent.pointerLeave(grid);
    expect(slot.queryByRole("tooltip")).toBeNull();
    fireEvent.mouseDown(slot.getByRole("tab", { name: x.metrics[2] }), { button: 0 });
    expect(norm((await slot.findByText(x.activity)).parentElement)).toContain(x.busiestCalls);
  });

  it("leaves the hours after now blank on today's row", async () => {
    const from = new Date(2026, 10, 1).getTime(), to = new Date(2026, 10, 7, 12, 30).getTime();
    const { slot } = await open("week/provider", { summary: (i: Input) => summary(i, { from, to }) });
    await slot.findByText(x.activity);
    expect(within(slot.getByRole("grid")).getAllByRole("gridcell")).toHaveLength(7 * 24 - 11); // 13:00..23:00 not yet
  });

  it("shows a single row when the day range covers one weekday", async () => {
    const from = new Date(2026, 10, 4, 0).getTime(), to = new Date(2026, 10, 4, 23).getTime(); // a Wednesday
    const { slot } = await open("day/provider", { summary: (i: Input) => summary(i, { from, to, heatmap: { cells: [HEAT[2]], busiest: HEAT[2] } }) });
    await slot.findByText(x.activity);
    expect(within(slot.getByRole("grid")).getAllByRole("row")).toHaveLength(1);
    expect(within(slot.getByRole("grid")).getAllByRole("row")[0]!.textContent).toContain(x.wk === "Mon" ? "Wed" : "ср");
  });

  it("draws both weekdays the last 24 hours span, Sunday before Monday, even with no calls on one of them", async () => {
    const from = new Date(2026, 10, 1, 18).getTime(), to = new Date(2026, 10, 2, 17).getTime(); // Sunday 18:00 to Monday 17:00
    const { slot } = await open("day/provider", { summary: (i: Input) => summary(i, { from, to, heatmap: { cells: [HEAT[1]], busiest: HEAT[1] } }) });
    await slot.findByText(x.activity);
    const rows = within(slot.getByRole("grid")).getAllByRole("row").map((r) => r.textContent);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain(x.wk === "Mon" ? "Sun" : "вс");
    expect(rows[1]).toContain(x.wk === "Mon" ? "Mon" : "пн");
  });

  it("lays out the thread rows: name, then project · model · provider · children, then fixed numeric columns", async () => {
    const { slot } = await open();
    const row = await slot.findByRole("button", { name: /Thread t3(?!\d)/ });
    expect(norm(row)).toContain(x.threadSub);
    expect(norm(row)).toContain(x.threadNums.join(""));
    const head = (await slot.findByText(x.threadHead[0]!)).parentElement!;
    expect(Array.from(head.children).map((c) => norm(c))).toEqual(x.threadHead);
  });

  it.each(Object.entries(COUNTS))("draws %s with %i buckets", async (range, count) => {
    const { slot } = await open(`${range}/provider`);
    await waitFor(() => expect(slot.container.querySelector("[data-bucket-count]")?.getAttribute("data-bucket-count")).toBe(String(count)));
    fireEvent.click(slot.getByRole("button", { name: x.table }));
    const table = (await slot.findAllByRole("table"))[0]!;
    expect(within(table).getAllByRole("row")).toHaveLength(count + 1);
  });

  it("draws a chart that a click does not frame and Tab does not stop on", async () => {
    // jsdom has no layout: give Recharts' ResponsiveContainer a size so the chart really renders.
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, top: 0, left: 0, right: 800, bottom: 320, width: 800, height: 320, toJSON() {} } as DOMRect);
    try {
      const { slot } = await open("day/provider");
      const surface = await waitFor(() => slot.container.querySelector("svg.recharts-surface") ?? Promise.reject(new Error("no chart")));
      expect(slot.container.querySelectorAll("svg.recharts-surface")).toHaveLength(1);
      expect(slot.container.querySelectorAll("[data-seg]").length).toBeGreaterThan(0);
      // Recharts gives these layers tabindex=-1, so a click focuses them; the chart container hides their outline.
      expect(slot.container.querySelectorAll("[class*=recharts-zIndex-layer]").length).toBeGreaterThan(0);
      expect(surface.hasAttribute("tabindex")).toBe(false);
      expect(surface.getAttribute("role")).toBeNull();
    } finally {
      rect.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("stacks each column largest first from the bottom and highlights the hovered series", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, top: 0, left: 0, right: 800, bottom: 320, width: 800, height: 320, toJSON() {} } as DOMRect);
    try {
      const data = reordered(), row = buildChart(data as never, "model", "week", makeT("en")).rows[1]!;
      const { slot } = await open("week/model", { summary: () => data });
      const segs = await waitFor(() => {
        const found = [...slot.container.querySelectorAll(`[data-seg^="${row.start}:"]`)];
        return found.length === 4 ? found : Promise.reject(new Error("no column"));
      });
      // Bottom up: a larger y is lower on the screen.
      const num = (el: Element, a: string) => Number(el.getAttribute(a));
      const bottomUp = segs.sort((a, b) => num(b, "y") - num(a, "y"));
      expect(bottomUp.map((el) => el.getAttribute("data-seg")!.split(":")[1])).toEqual(row.order);
      const low = bottomUp[0]!;
      fireEvent.mouseMove(low.closest(".relative")!, { clientX: num(low, "x") + 2, clientY: num(low, "y") + num(low, "height") / 2 });
      const tip = await slot.findByRole("tooltip");
      expect(norm(tip.querySelector(".bg-muted"))).toContain("gpt-5");
    } finally {
      rect.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("remembers the last range and metric and opens with them", async () => {
    localStorage.clear();
    const first = await page("week/provider", {}, lang);
    await first.slot.findByText(x.money);
    fireEvent.mouseDown(first.slot.getByRole("tab", { name: x.month }), { button: 0 });
    expect(localStorage.getItem("tokenomos:range")).toBe("month");
    fireEvent.mouseDown(first.slot.getByRole("tab", { name: x.metrics[2] }), { button: 0 });
    expect(localStorage.getItem("tokenomos:metric")).toBe("calls");
    cleanup();
    const { slot } = await page("", {}, lang);
    await waitFor(() => expect(slot.inspection.rpcCalls.find((c) => c.method === "summary")?.input).toMatchObject({ range: "month" }));
    expect((await slot.findByRole("tab", { name: x.metrics[2] })).getAttribute("aria-selected")).toBe("true");
    localStorage.clear();
  });

  it("opens with the default grouping from the settings when the URL has none", async () => {
    const { slot } = await page("", {}, lang, { defaultGrouping: "model" });
    await waitFor(() => expect(slot.inspection.rpcCalls.find((c) => c.method === "summary")?.input).toMatchObject({ range: "week", by: "model" }));
  });

  it("offers exactly four ranges and writes range and grouping to the URL", async () => {
    const { slot } = await open();
    await slot.findByText(x.money);
    expect(slot.getAllByRole("tab").slice(2).map((t) => t.textContent)).toEqual(x.tabs);
    fireEvent.mouseDown(slot.getByRole("tab", { name: x.month }), { button: 0 });
    fireEvent.mouseDown(slot.getByRole("tab", { name: x.byModel }), { button: 0 });
    // Radix fires on both mouse-down and focus, so check membership rather than the exact log.
    expect(slot.inspection.navigateCalls).toContainEqual({ method: "toPluginPanel", path: "tokenomos", options: { subPath: "month/provider", replace: true } });
    expect(slot.inspection.navigateCalls).toContainEqual({ method: "toPluginPanel", path: "tokenomos", options: { subPath: "week/model", replace: true } });
  });

  it("shows skeletons on the first load only, not on refetch", async () => {
    let calls = 0;
    const gates: (() => void)[] = [];
    const gate = () => new Promise<void>((resolve) => gates.push(resolve));
    const { slot } = await open("week/provider", { summary: async (i: Input) => { calls++; await gate(); return summary(i); } });
    expect(slot.getAllByTestId("skeleton").length).toBeGreaterThan(0);
    gates[0]!();
    await slot.findByText(x.money);
    void slot.experimental_invalidateRpc(null); // the refetch stays pending behind its gate
    await waitFor(() => expect(calls).toBe(2));
    expect(slot.queryAllByTestId("skeleton")).toHaveLength(0);
    expect(slot.getByText(x.money)).toBeTruthy();
    gates[1]!();
  });

  it("opens a thread from the list and pages with the more button", async () => {
    const { slot } = await open();
    const row = await slot.findByRole("button", { name: /Thread t3(?!\d)/ });
    fireEvent.click(row);
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "t3" });
    fireEvent.click(slot.getByRole("button", { name: x.more }));
    expect(await slot.findByRole("button", { name: /Thread t-next/ })).toBeTruthy();
    expect(slot.queryByRole("button", { name: x.more })).toBeNull();
  });

  it("lists compactions with a negative net shown as a cost", async () => {
    const { slot } = await open();
    const row = await slot.findByRole("button", { name: /Compacted thread/ });
    expect(norm(row)).toContain(x.netCost);
    expect(norm(row)).toContain(x.cost);
    expect(norm(row)).toContain("Idle Compact");
    expect(norm(row)).toContain("900K → 120K");
    expect(norm(row)).toContain(x.ownCost);
    expect(norm(row)).toContain(x.partial);
  });
});

describe.each(LANGS)("backfill banner (%s)", (lang) => {
  const banner = { en: "Loading history: 860 of 4,690 threads — numbers are incomplete", ru: "Загружается история: 860 из 4 690 тредов — цифры неполные" }[lang];
  const running = { processedThreads: 860, totalThreads: 4690, done: false, startedAt: 1 };

  it("shows progress and marks the KPI money with ~ while the import runs", async () => {
    const { slot } = await page("week/provider", { backfill: () => running, summary: (i: Input) => summary(i, { kpis: kpis({ estimated: false }) }) }, lang);
    expect(await slot.findByText(banner)).toBeTruthy();
    expect(await slot.findByText(L[lang].money)).toBeTruthy();
    expect(slot.inspection.rpcCalls.map((c) => c.method)).not.toContain("status");
  });

  it("drops the banner once a usage refresh reports the import finished", async () => {
    let done = false;
    const { slot } = await page("week/provider", { backfill: () => ({ ...running, done }) }, lang);
    expect(await slot.findByText(banner)).toBeTruthy();
    done = true;
    await slot.experimental_invalidateRpc(["usage"]);
    await waitFor(() => expect(slot.queryByRole("status")).toBeNull());
  });

  it.each([["done", { ...running, done: true }], ["absent", undefined]])("hides the banner when the import is %s", async (_name, backfill) => {
    const { slot } = await page("week/provider", { ...(backfill ? { backfill: () => backfill } : {}), summary: (i: Input) => summary(i, { kpis: kpis({ estimated: false }) }) }, lang);
    expect(await slot.findByText(lang === "en" ? "$12.40" : "$12,40")).toBeTruthy();
    expect(slot.queryByRole("status")).toBeNull();
  });
});

describe("expenses reads and the Unit economics section", () => {
  it.each(["day", "week", "month", "3m"] as const)("stops the summary and import reads under Unit economics (%s) and refreshes them on return", async (range) => {
    let processedThreads = 1;
    const { app, slot } = await page(`${range}/model/p1`, {
      backfill: () => ({ processedThreads, totalThreads: 9, done: false, startedAt: 1 }),
      "delivery.projects": () => ({ projects: [] }),
    });
    const reads = (method: string) => slot.inspection.rpcCalls.filter((c) => c.method === method);
    const counts = () => [reads("summary").length, reads("backfill").length];
    const open = (name: string) => fireEvent.mouseDown(slot.getByRole("tab", { name }), { button: 0 });
    await slot.findByText(/Loading history: 1 of 9 threads/);
    expect(counts()).toEqual([1, 1]);
    await slot.experimental_invalidateRpc(["usage"]);
    await waitFor(() => expect(counts()).toEqual([2, 2]));

    open("Unit economics");
    await slot.experimental_invalidateRpc(["usage"]);
    const next = range === "day" ? "week" : "day";
    const Panel = app.navPanels[0]!.component;
    slot.rerender(<Panel subPath={`${next}/model/p1`} />);
    await slot.experimental_invalidateRpc(["usage"]);
    expect(counts()).toEqual([2, 2]);

    processedThreads = 7;
    open("Expenses");
    await slot.findByText(/Loading history: 7 of 9 threads/);
    expect(counts()).toEqual([3, 3]);
    expect(reads("summary").at(-1)!.input).toEqual({ range: next, by: "model", projectId: "p1", compactions: true });
    await slot.experimental_invalidateRpc(["usage"]);
    await waitFor(() => expect(counts()).toEqual([4, 4]));
  });
});

describe("compaction list and total", () => {
  const saving = (usd: number | null, partial = false) => ({ usd, tokens: 1000, partial, excludesOwnCost: false });
  const of = (projectId?: string) => projectId === "p2"
    ? [{ ...compaction, id: "z", title: "Other project", saving: saving(3) }]
    : [{ ...compaction, id: "b", title: "Newest", saving: saving(1.25) }, { ...compaction, id: "a", title: "Unpriced", saving: saving(null, true) }, { ...compaction, id: "c", title: "Oldest", saving: saving(0.75, true) }];

  it("follows the summary of the chosen project: order, total and the incomplete marks", async () => {
    const { app, slot } = await page("week/provider/p1", { summary: (i: Input) => summary(i, { compactions: of(i.projectId) }) });
    const header = await slot.findByText(/3 compactions/);
    expect(norm(header)).toContain("saved ~$2.00*");
    expect(norm(header)).toContain("1 without data");
    const rows = () => slot.getAllByRole("button", { name: /Newest|Unpriced|Oldest|Other project/ }).map((b) => norm(b));
    expect(rows()).toEqual([expect.stringContaining("Newest"), expect.stringContaining("Unpriced"), expect.stringContaining("Oldest")]);
    expect(rows()[1]).toContain("partial");
    expect(rows()[0]).not.toContain("partial");
    const Panel = app.navPanels[0]!.component;
    slot.rerender(<Panel subPath="week/provider/p2" />);
    await waitFor(() => expect(norm(slot.getByText(/1 compaction/))).toContain("saved ~$3.00"));
    expect(rows()).toEqual([expect.stringContaining("Other project")]);
  });
});

describe.each(LANGS)("settings (%s)", (lang) => {
  const x = L[lang];
  it("groups the settings and saves each one on its own, hiding bb's flat list", async () => {
    const app = await loadPluginApp(() => import("./app"));
    // Stand-in for bb's own native list, which the grouped settings replace.
    const native = document.createElement("div");
    native.innerHTML = '<h3>Configuration</h3><div id="card"><div id="native"><input aria-label="Language"><input aria-label="Count usage outside BB"></div></div>';
    document.body.append(native);
    const slot = renderSlot(app.settingsSections![0]!, {}, {
      settings: { ...settingsFor(lang), contextWatchTokens: 300000, includeOutsideBb: false },
      rpc: { "config.set": () => ({ ok: true }), status: () => ({ sources: [], degradedThreads: 0, disk: { bytes: 0, pages: 0, freePages: 0, rows: {} } }), prices: () => ({ version: "v1", entries: [] }) },
    });
    const groups = lang === "en" ? ["General", "Provider limits", "Long sessions", "Savings and prices", "Data"] : ["Общие", "Лимиты провайдеров", "Долгие сессии", "Экономия и цены", "Данные"];
    for (const g of groups) expect(await slot.findByRole("heading", { name: g })).toBeTruthy();
    await waitFor(() => expect((document.getElementById("card") as HTMLElement).style.display).toBe("none")); // the empty host card goes too
    fireEvent.click(slot.getByRole("switch", { name: lang === "en" ? "Count usage outside bb" : "Учитывать использование вне bb" }));
    const threshold = slot.getByLabelText(lang === "en" ? "Show in Watchlist from, tokens" : "Показывать в списке «Под наблюдением» от, токенов");
    fireEvent.change(threshold, { target: { value: "400000" } });
    fireEvent.blur(threshold);
    await waitFor(() => expect(slot.inspection.rpcCalls.filter((c) => c.method === "config.set").map((c) => c.input)).toEqual([
      { key: "includeOutsideBb", value: true }, { key: "contextWatchTokens", value: 400000 },
    ]));
    native.remove();
  });

  it.each(lang === "en" ? ["Heavy model target, %"] : ["Цель для тяжёлых моделей, %"])("keeps the saved value when %s is cleared, and saves an explicit 0", async (label) => {
    const app = await loadPluginApp(() => import("./app"));
    const slot = renderSlot(app.settingsSections![0]!, {}, {
      settings: settingsFor(lang),
      rpc: { "config.set": () => ({ ok: true }), status: () => ({ sources: [], degradedThreads: 0, disk: { bytes: 0, pages: 0, freePages: 0, rows: {} } }), prices: () => ({ version: "v1", entries: [] }) },
    });
    const field = (await slot.findByLabelText(label)) as HTMLInputElement;
    const saved = field.value;
    const writes = () => slot.inspection.rpcCalls.filter((c) => c.method === "config.set").map((c) => (c.input as { value: unknown }).value);
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.blur(field);
    expect(field.value).toBe(saved);
    fireEvent.change(field, { target: { value: "0" } });
    fireEvent.blur(field);
    await waitFor(() => expect(writes()).toEqual([0]));
  });

  it("renders sources and saves or resets a price override", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const setPriceOverride = vi.fn(() => ({ ok: true as const }));
    const rates = { input: 3, output: 15, cacheRead: 0.3, cacheWriteShort: 3.75, cacheWriteLong: 6 };
    const slot = renderSlot(app.settingsSections![0]!, {}, {
      settings: settingsFor(lang),
      rpc: {
        status: () => ({
          sources: [{ id: "claude-file", lastIngestAt: Date.UTC(2026, 10, 3, 12), rows: 1234, lastError: "boom", state: "ok" }],
          degradedThreads: 2, disk: { bytes: 5 * 1024 * 1024, pages: 100, freePages: 3, rows: { usage_hourly: 77 } },
        }),
        prices: () => ({ version: "v1", entries: [{ model: "claude-opus-4", rates, overridden: true, verified: true }] }),
        setPriceOverride, prune: () => ({ deletedRows: 7 }),
      },
    });
    expect(await slot.findByText(x.sourceName)).toBeTruthy();
    expect(slot.getByText(x.rows)).toBeTruthy();
    expect(slot.getByText("boom")).toBeTruthy();
    expect(slot.getByText(x.degraded)).toBeTruthy();
    expect(slot.getByText(/usage_hourly: 77/)).toBeTruthy();

    // No Save button: a rate saves itself when its field loses focus; an unchanged field sends nothing.
    const input = await slot.findByLabelText(x.input);
    expect(slot.queryByRole("button", { name: x.save })).toBeNull();
    fireEvent.blur(input);
    fireEvent.change(input, { target: { value: "4.5" } });
    fireEvent.blur(input);
    await waitFor(() => expect(slot.inspection.rpcCalls.filter((c) => c.method === "setPriceOverride")).toEqual([{ method: "setPriceOverride", input: { model: "claude-opus-4", rates: { input: 4.5 } } }]));

    fireEvent.click(slot.getByRole("button", { name: x.reset }));
    await waitFor(() => expect(slot.inspection.rpcCalls.at(-1)).toEqual({ method: "setPriceOverride", input: { model: "claude-opus-4", rates: null } }));

    fireEvent.click(slot.getByRole("button", { name: x.prune }));
    await waitFor(() => expect(slot.inspection.rpcCalls.some((c) => c.method === "prune")).toBe(true));
  });
});

describe("language", () => {
  it("defaults to English and switches to Russian through the language setting", async () => {
    const en = await page("week/provider", {}, "en");
    expect(await en.slot.findByText("Token mix")).toBeTruthy();
    cleanup();
    const ru = await page("week/provider", {}, "ru");
    expect(await ru.slot.findByText("Структура токенов")).toBeTruthy();
    cleanup();
    // An unknown value falls back to English.
    const app = await loadPluginApp(() => import("./app"));
    const odd = renderSlot(app.navPanels[0]!, { subPath: "week/provider" }, { rpc: handlers(), settings: { language: "de" } });
    expect(await odd.findByText("Token mix")).toBeTruthy();
  });

  it("has the same keys and placeholders in both dictionaries", () => {
    const keys = (d: Record<string, unknown>) => Object.keys(d).sort();
    expect(keys(DICTIONARIES.ru)).toEqual(keys(DICTIONARIES.en));
    const holes = (v: unknown) => [...JSON.stringify(v).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).filter((n, i, all) => all.indexOf(n) === i).sort();
    for (const k of keys(DICTIONARIES.en)) expect([k, holes(DICTIONARIES.ru[k as never])]).toEqual([k, holes(DICTIONARIES.en[k as never])]);
  });

  it("picks plural forms with Intl.PluralRules", () => {
    expect([1, 2].map((n) => translate("en", "chart.intervals", { n }))).toEqual(["1 interval", "2 intervals"]);
    expect([1, 2, 5, 21].map((n) => translate("ru", "chart.intervals", { n }))).toEqual(["1 интервал", "2 интервала", "5 интервалов", "21 интервал"]);
  });

  it("keeps Cyrillic out of the UI sources except i18n.ts", () => {
    const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
    const offenders = [...files("components"), "app.tsx"].filter((f) => /\.tsx?$/.test(f) && !f.endsWith("i18n.ts") && /[\u0400-\u04FF]/.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
});

describe("helpers", () => {
  const en = makeT("en"), ru = makeT("ru");

  it("formats tokens and money per locale", () => {
    expect(fmtTokens(1_200_000, en)).toBe("1.2M");
    expect(fmtTokens(1_200_000, ru)).toBe("1,2M");
    expect(fmtTokens(340_000, en)).toBe("340K");
    expect(fmtTokens(950, en)).toBe("950");
    expect(fmtUsd(12.4, en)).toBe("$12.40");
    expect(fmtUsd(12.4, ru)).toBe("$12,40");
    expect(fmtUsd(0.004, en)).toBe("$0.0040");
    expect(fmtCost(cost(12.4, 1, 1, 1, { partial: true }), en)).toBe("~$12.40");
    expect(fmtCost(cost(12.4), en)).toBe("$12.40");
    expect(fmtCost(cost(null), en)).toBeNull();
    expect(bucketLabel("day", Date.UTC(2026, 10, 1, 5), en)).toMatch(/^\d\d:00$/);
  });

  it("round-trips the sub path and falls back to week/provider", () => {
    expect(parseSubPath(toSubPath("3m", "model"))).toEqual({ range: "3m", by: "model" });
    expect(parseSubPath("month", "model")).toMatchObject({ range: "month", by: "model" }); // a URL without grouping takes the default
    expect(parseSubPath("month/provider", "model").by).toBe("provider");
    expect([fmtSpan(87 * 3_600_000 + 59_000, en), fmtSpan(15 * 3_600_000, ru), fmtSpan(48 * 3_600_000, en), fmtSpan(10_000, en)]).toEqual(["3 d 15 h", "15 ч", "2 d", "<1 min"]);
    const accounts = [{ providerId: "codex", label: "a@example.com", plan: "pro" }, { providerId: "codex", label: "b@example.com", plan: "pro" }, { providerId: "claude-code", label: "c@example.com", plan: "max" }];
    expect(accounts.map((x) => accountName(x, accounts, en))).toEqual(["a@example.com", "b@example.com", "Claude Code"]);
    expect(fmtPlan("self_serve_business_pro")).toBe("Self serve business pro");
    expect([fmtSpan(4 * 3_600_000 + 59 * 60_000, en), fmtSpan(12 * 60_000 + 5_000, ru)]).toEqual(["4 h 59 min", "12 мин"]);
    expect(parseSubPath(toSubPath("day", "provider", "~outside"))).toEqual({ range: "day", by: "provider", project: "~outside" });
    expect(toSubPath("day", "provider", "a/b")).toBe("day/provider/a%2Fb");
    expect(parseSubPath("nonsense")).toEqual({ range: "week", by: "provider" });
    expect(parseSubPath("")).toEqual({ range: "week", by: "provider" });
  });

  it("computes the delta from dollars, falling back to tokens", () => {
    expect(delta(cost(12), cost(10), en)).toBe("+20% vs previous period");
    expect(delta(cost(12), cost(10), ru)).toMatch(/^\+20\s%\sк прошлому периоду$/);
    expect(delta(cost(null, 2000, 0, 0), cost(null, 1000, 0, 0), en)).toContain("(tokens)");
    expect(delta(cost(null, 2000, 0, 0), cost(null, 1000, 0, 0), ru)).toContain("(токены)");
    expect(delta(cost(1), null, en)).toBeNull();
  });

  it("keeps provider colors fixed and groups models by provider, each provider's rest last", () => {
    const s = summary({ range: "week", by: "provider" }, {});
    const byProvider = buildChart(s as never, "provider", "week", en);
    expect(byProvider.slots.map((x) => [x.id, x.label])).toEqual([["s1", "Claude Code"], ["s2", "Codex"]]);
    const keys = ["gpt-5", "claude-sonnet-4", "other:claude-code", "claude-opus-4"];
    const provider = (k: string) => (k.startsWith("gpt") ? "codex" : "claude-code");
    const base = summary({ range: "week", by: "model" });
    const m = {
      ...base,
      buckets: base.buckets.map((b, i) => ({ ...b, series: Object.fromEntries(keys.map((k, j) => [k, { ...cost(k === "claude-opus-4" ? 50 : j + i + 1), calls: 1 }])) })),
      breakdown: keys.map((k) => ({ key: k, label: k, provider: provider(k), cost: cost(1), calls: 1 })),
    };
    const byModel = buildChart(m as never, "model", "week", en);
    expect(byModel.slots.map((x) => [x.label, x.group])).toEqual([
      ["claude-opus-4", "claude-code"], ["claude-sonnet-4", "claude-code"], ["Other", "claude-code"], ["gpt-5", "codex"],
    ]);
    expect(byModel.slots[0]!.color).not.toBe(byModel.slots[1]!.color); // shades of one provider color
    expect(byModel.slots[2]!.title).toBe("Claude Code · Other");
    expect(buildChart(m as never, "model", "week", ru).slots[2]!.title).toBe("Claude Code · Другое");
    expect(byModel.rows).toHaveLength(7);
  });

  it("orders each column largest first: providers by their total, models by value, each Other last", () => {
    const unknown = reordered();
    const other = unknown.breakdown.find(b => b.key === "other:claude-code")!;
    Object.assign(other, { members: [{ model: "unpriced", cost: { ...cost(0), usd: null, partial: true }, calls: 1 }] });
    for (const bucket of unknown.buckets) if (bucket.series["other:claude-code"]) Object.assign(bucket.series["other:claude-code"]!, { usd: null });
    expect(buildChart(unknown as never, "model", "week", en).slots.some(s => s.rest && s.members?.[0]?.model === "unpriced")).toBe(true);
    const keys = [...Array.from({length:10}, (_,i) => `model-${i}`), "other:claude-code"];
    const capped = { ...unknown, buckets: [usageDay(Object.fromEntries(keys.map(k => [k,1])),0)], breakdown: keys.map(k => ({ key:k, label:k, provider:"claude-code", cost:cost(1), calls:1 })) };
    expect(new Set(buildChart(capped as never,"model","week",en).slots.map(s=>s.color)).size).toBe(11);
    const four = { ...capped, buckets: [usageDay(Object.fromEntries(keys.slice(0,4).map(k=>[k,1])),0)], breakdown:capped.breakdown.slice(0,4) };
    expect(buildChart(four as never,"model","week",en).slots.map(s=>s.color)).toEqual(expect.arrayContaining([expect.stringContaining(" 70%"),expect.stringContaining(" 48%"),expect.stringContaining(" 32%") ]));
    const byModel = buildChart(reordered() as never, "model", "week", en);
    const labels = (ids: string[]) => ids.map((id) => byModel.slots.find((s) => s.id === id)!.label);
    expect(byModel.slots.map((s) => s.label)).toEqual(["claude-opus-4", "claude-sonnet-4", "Other", "gpt-5"]); // the legend keeps the range order
    // Each column bottom to top, the column's zero series last; the hover card lists the same order top to bottom without them.
    expect(byModel.rows.map((r) => labels(r.order))).toEqual([
      ["claude-opus-4", "claude-sonnet-4", "Other", "gpt-5"],
      ["gpt-5", "claude-sonnet-4", "claude-opus-4", "Other"],
      ["claude-sonnet-4", "claude-opus-4", "Other", "gpt-5"],
    ]);
    expect(byModel.rows.map((r) => tipOrder(byModel, r).map((s) => s.label))).toEqual([
      ["claude-opus-4", "claude-sonnet-4", "Other", "gpt-5"],
      ["gpt-5", "claude-sonnet-4", "claude-opus-4", "Other"],
      ["claude-sonnet-4", "claude-opus-4"],
    ]);
    const p = { ...summary({ range: "week", by: "provider" }), buckets: [usageDay({ "claude-code": 10, codex: 20, acme: 30 }, 0)], breakdown: [] };
    const byProvider = buildChart(p as never, "provider", "week", en);
    expect(tipOrder(byProvider, byProvider.rows[0]!).map((s) => s.label)).toEqual(["Codex", "Claude Code", "Other"]);
  });

  it("bounds the segment floors when three providers each have eleven series", () => {
    const providers = ["claude-code", "codex", "antigravity"];
    const entries = providers.flatMap(p => Array.from({length:11}, (_,i) => ({ key:`${p}-model-${i}`, provider:p })));
    const points = (total:number) => Object.fromEntries(entries.map(({key}) => [key,total/entries.length]));
    const data = { ...summary({range:"week",by:"model"}),
      buckets: [usageDay(points(1000),0),usageDay(points(20),1)],
      breakdown: entries.map(({key,provider}) => ({key,label:key,provider,cost:cost(1),calls:1})) };
    const model = buildChart(data as never,"model","week",en);
    expect(model.slots).toHaveLength(33);
    const heights = model.rows.map(r => Object.values(r.disp).reduce((a,b)=>a+b,0));
    expect(heights[0]).toBeCloseTo(1000);
    expect(heights[1]).toBeLessThanOrEqual(420 + 1e-8);
    expect(model.rows.map(r => r.total)).toEqual([expect.closeTo(1000),expect.closeTo(20)]);
  });

  it("draws small segments at a minimum height, keeps order and the column total", () => {
    const h = spread([1000, 10, 0.1, 0], 30);
    expect(h[3]).toBe(0);
    expect(h[2]).toBe(30);
    expect(h[0]!).toBeGreaterThan(h[1]!);
    expect(h[1]!).toBeGreaterThan(30);
    expect(h.reduce((a, b) => a + b, 0)).toBeCloseTo(1010.1);
    expect(spread([1, 2], 30)).toEqual([30, 30]); // a column too short for its minimums grows to hold them
  });

  it("finds the hovered column only inside the bar and the nearest segment across its gaps", () => {
    const segs = (pairs: [string, number, number][]) => new Map(pairs.map(([id, a, b]) => [id, [a, b] as [number, number]]));
    const geo = new Map([[1, { x: 10, w: 20, segs: segs([["s1", 100, 200], ["s2", 50, 96]]) }], [2, { x: 50, w: 20, segs: segs([["s1", 180, 200]]) }]]);
    // Between the bars, beside a bar and above its top segment there is no column.
    expect([pickColumn(geo, 20, 98), pickColumn(geo, 60, 190), pickColumn(geo, 40, 190), pickColumn(geo, 5, 150), pickColumn(geo, 20, 40), pickColumn(geo, 60, 150)])
      .toEqual([1, 2, null, null, null, null]);
    expect([pickSegment(geo.get(1)!.segs, 98), pickSegment(geo.get(1)!.segs, 60), pickSegment(geo.get(1)!.segs, 150)]).toEqual(["s1", "s2", "s1"]);
  });
});

describe.each(LANGS)("watchlist (%s)", (lang) => {
  const x = lang === "en"
    ? { title: "Watchlist", sub: "threads with a large context that are still working", head: ["Thread", "Context", "Calls / h", "~$ per call", "~$ last hour"], row: "Codex · gpt-5412K12$0.35$4.20", threads: "Threads" }
    : { title: "Под наблюдением", sub: "треды с большим контекстом, которые продолжают работать", head: ["Тред", "Контекст", "Вызовов / ч", "~$ за вызов", "~$ за час"], row: "Codex · gpt-5412K12$0,35$4,20", threads: "Треды" };
  const item = { threadId: "w1", title: "Long refactor", provider: "codex", model: "gpt-5", contextTokens: 412_000, callsLastHour: 12, readCostPerCallUsd: 0.35, costLastHourUsd: 4.2, lastCallAt: Date.UTC(2026, 10, 3, 12) };
  const open = (items: unknown[]) => page("week/provider", { watchlist: () => ({ items }) }, lang);

  it("renders the section with a subtitle, the column headers and the row numbers", async () => {
    localStorage.clear();
    const { slot } = await open([item]);
    const header = await slot.findByRole("button", { name: x.title });
    expect(norm(header.parentElement)).toContain(x.sub);
    const row = await slot.findByRole("button", { name: /Long refactor/ });
    expect(norm(row.closest("ul")!.previousElementSibling).replace(/\s/g, "")).toBe(x.head.join("").replace(/\s/g, ""));
    expect(norm(row).replace(/Long refactor/, "").replace(/\s/g, "")).toBe(x.row.replace(/\s/g, ""));
    // It sits above the Threads section and does not depend on the range or project.
    expect(header.compareDocumentPosition(await slot.findByRole("button", { name: x.threads })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(slot.inspection.rpcCalls.find((c) => c.method === "watchlist")?.input).toEqual({});
  });

  it("shows no price for null costs", async () => {
    const { slot } = await open([{ ...item, readCostPerCallUsd: null, costLastHourUsd: null }]);
    expect(norm(await slot.findByRole("button", { name: /Long refactor/ }))).toContain(L[lang].noPrice);
  });

  it("is hidden entirely when there are no items", async () => {
    const { slot } = await open([]);
    await slot.findByText(L[lang].money);
    await waitFor(() => expect(slot.inspection.rpcCalls.some((c) => c.method === "watchlist")).toBe(true));
    expect(slot.queryByText(x.title)).toBeNull();
  });

  it("opens the thread on click and collapses like Threads", async () => {
    localStorage.clear();
    const { slot } = await open([item]);
    fireEvent.click(await slot.findByRole("button", { name: /Long refactor/ }));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "w1" });
    fireEvent.click(slot.getByRole("button", { name: x.title }));
    expect(localStorage.getItem("tokenomos:section:watchlist")).toBe("closed");
    expect(slot.queryByRole("button", { name: /Long refactor/ })).toBeNull();
    localStorage.clear();
  });
});

describe("collapsible sections and compaction total", () => {
  it("collapses Threads without fetching it and remembers the choice", async () => {
    localStorage.clear();
    const topThreads = vi.fn((i: { offset: number }) => ({ items: [thread(`t${i.offset}`)], hasMore: false }));
    const { slot } = await page("week/provider", { topThreads });
    const header = await slot.findByRole("button", { name: "Threads" });
    expect(header.getAttribute("aria-expanded")).toBe("true");
    header.click();
    expect(localStorage.getItem("tokenomos:section:threads")).toBe("closed");
    slot.unmount();
    topThreads.mockClear();
    const again = await page("week/provider", { topThreads });
    expect((await again.slot.findByRole("button", { name: "Threads" })).getAttribute("aria-expanded")).toBe("false");
    expect(topThreads).not.toHaveBeenCalled();
    localStorage.clear();
  });

  it("shows the overall compaction saving and how many have no data", async () => {
    localStorage.clear();
    const items = [
      { ...compaction, id: "a", saving: { usd: 1.25, tokens: 1, partial: false, excludesOwnCost: false } },
      { ...compaction, id: "b", saving: { usd: 0.75, tokens: 1, partial: false, excludesOwnCost: false } },
      { ...compaction, id: "c", saving: { usd: null, tokens: 0, partial: true, excludesOwnCost: true } },
    ];
    const { slot } = await page("week/provider", { summary: (i: Input) => summary(i, { compactions: items }) });
    const header = await slot.findByText(/3 compactions/);
    expect(norm(header)).toContain("saved ~$2.00");
    expect(norm(header)).toContain("1 without data");
  });
});

describe.each(LANGS)("plan size alert (%s)", (lang) => {
  const en = lang === "en";
  const now = Date.now(), H = 3_600_000;
  const win = { id: "w", label: "Weekly limit", kind: "weekly", model: null, usedPercent: 6, resetsAt: now + 100 * H, startsAt: now - 68 * H, elapsedShare: 0.4, forecastPercent: 25, runsOutAt: null, usage: null };
  const acc = (providerId: string, label: string, plan: string | null, sizeAlert: unknown = null) => ({ providerId, label, plan, status: "ok", message: null, observedAt: 1, windows: [win], sizeAlert });
  const unset = { kind: "unset", fallback: false };
  const limits = (...accounts: unknown[]) => () => ({ heavyModels: [], heavyTarget: null, accounts });
  const triangle = en ? "Check the plan size" : "Проверьте размер тарифа";
  const label = (s: string) => s.replace(/\s+/g, " ");

  async function hint(link: HTMLElement) {
    fireEvent.pointerMove(link, { pointerType: "mouse" });
    const text = label((await within(document.body).findByRole("tooltip")).textContent!);
    fireEvent.keyDown(link, { key: "Escape" });
    await waitFor(() => expect(within(document.body).queryByRole("tooltip")).toBeNull());
    return text;
  }

  it("marks a card whose size needs a look, says why and links to that size", async () => {
    localStorage.clear();
    const { slot } = await page("week/provider", { limits: limits(
      acc("claude-code", "Claude Code", "Max"),
      acc("codex", "Codex", "Pro", unset),
      acc("antigravity", "Antigravity", null, { kind: "changed", price: 24, baseline: 1.2, size: 1 }),
    ) }, lang);
    const links = await slot.findAllByRole("link", { name: triangle });
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["/settings/plugins/tokenomos#plan-size-codex:pro", "/settings/plugins/tokenomos#plan-size-antigravity:antigravity"]);
    expect(await hint(links[0]!)).toContain(en ? "The plan size is not set, so the combined forecast" : "Размер тарифа не задан, поэтому общий прогноз");
    expect(await hint(links[1]!)).toContain(en
      ? "seems to have grown about 20 times: 1% of the limit now costs ~$24.00, before ~$1.20. The plan size in the settings is unchanged, 1."
      : "похоже, выросла примерно в 20 раз: 1% лимита теперь стоит ~$24,00, раньше ~$1,20. Размер тарифа в настройках прежний, 1.");
  });

  it("says a shrunk subscription shrank, and that a size for the whole provider stands in", async () => {
    localStorage.clear();
    const { slot } = await page("week/provider", { limits: limits(
      acc("antigravity", "Antigravity", null, { kind: "changed", price: 1, baseline: 4, size: 5 }),
      acc("codex", "Codex", "Plus", { kind: "unset", fallback: true }),
    ) }, lang);
    const [shrank, fallback] = await slot.findAllByRole("link", { name: triangle });
    expect(await hint(shrank!)).toContain(en ? "shrunk about 4 times" : "уменьшилась примерно в 4 раза");
    expect(await hint(fallback!)).toContain(en ? "by the value for the whole provider" : "по значению на весь провайдер");
  });

  it("marks a pool once, naming the plans with no size", async () => {
    localStorage.clear();
    const { slot } = await page("week/provider", { limits: limits(acc("codex", "first@example.com", "Pro"), acc("codex", "second@example.com", "Plus", unset)) }, lang);
    const links = await slot.findAllByRole("link", { name: triangle });
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute("href")).toBe("/settings/plugins/tokenomos#plan-size-codex");
    expect(await hint(links[0]!)).toContain(en ? "The size of the Plus plan is not set" : "Для тарифа Plus размер не задан");
  });

  it("links each card of an unpooled provider to its own plan row", async () => {
    localStorage.clear();
    const accounts = [acc("codex", "first@example.com", "Pro", unset), acc("codex", "second@example.com", "Plus", unset)];
    const { slot } = await page("week/provider", { limits: limits(...accounts) }, lang, { poolAccounts: false } as never);
    const links = await slot.findAllByRole("link", { name: triangle });
    const hashes = links.map((a) => a.getAttribute("href")!.split("#")[1]!);
    expect(hashes).toEqual(["plan-size-codex:pro", "plan-size-codex:plus"]);
    slot.unmount();
    const scrolled: Element[] = [];
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { scrolled.push(this); });
    for (const [i, hash] of hashes.entries()) {
      window.location.hash = hash;
      const form = await settings(accounts);
      await waitFor(() => expect(scrolled).toHaveLength(i + 1));
      expect(scrolled[i]!.textContent).toContain(accounts[i]!.plan);
      expect(scrolled[i]!.textContent).not.toContain(accounts[1 - i]!.plan);
      form.unmount();
    }
    window.location.hash = "";
    scroll.mockRestore();
  });

  const quiet = { status: () => ({ sources: [], degradedThreads: 0, disk: { bytes: 0, pages: 0, freePages: 0, rows: {} } }), prices: () => ({ version: "v1", entries: [] }),
    "config.set": () => ({ ok: true }), "plan.accept": () => ({ ok: true }) };
  async function settings(accounts: unknown[], values: Record<string, string> = {}) {
    const app = await loadPluginApp(() => import("./app"));
    return renderSlot(app.settingsSections![0]!, {}, { settings: { ...settingsFor(lang), ...values }, rpc: { ...quiet, limits: limits(...accounts) } });
  }
  const writes = (slot: Awaited<ReturnType<typeof settings>>, method: string) => slot.inspection.rpcCalls.filter((c) => c.method === method).map((c) => c.input);

  it("has a size field for a single subscription and for several, with the note under the flagged one", async () => {
    const scrolled: Element[] = [];
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { scrolled.push(this); });
    window.location.hash = "#plan-size-codex";
    const slot = await settings([
      acc("antigravity", "Antigravity", null, { kind: "changed", price: 24, baseline: 1.2, size: 1 }),
      acc("codex", "first@example.com", "Pro"), acc("codex", "second@example.com", "Plus", unset),
    ], { planMultipliers: "antigravity=1, pro=20" });
    const agy = (await slot.findByLabelText("Antigravity")) as HTMLInputElement;
    expect(agy.value).toBe("1");
    expect((slot.getByLabelText("Pro") as HTMLInputElement).value).toBe("20");
    expect((slot.getByLabelText("Plus") as HTMLInputElement).value).toBe("");
    const codex = document.getElementById("plan-size-codex")!;
    expect(label(codex.textContent!)).toContain(en ? "Set the size: without it the combined forecast is not computed." : "Задайте размер: без него общий прогноз не считается.");
    // The link's section is scrolled to its flagged row, once the accounts are there.
    await waitFor(() => expect(scrolled).toEqual([codex.querySelector("[data-plan-alert]")]));
    expect(scrolled[0]!.textContent).toContain("Plus");
    const section = document.getElementById("plan-size-antigravity")!;
    expect(label(section.textContent!)).toContain(en ? "seems to have grown about 20 times, and the size is unchanged." : "похоже, выросла примерно в 20 раз, а размер прежний.");
    fireEvent.click(within(section).getByRole("button", { name: en ? "The size is right" : "Размер верный" }));
    await waitFor(() => expect(writes(slot, "plan.accept")).toEqual([{ providerId: "antigravity" }]));
    expect(within(codex).queryByRole("button", { name: en ? "The size is right" : "Размер верный" })).toBeNull();
    window.location.hash = "";
    scroll.mockRestore();
  });

  it("saves a plan-less size under the provider's id, and shows an invalid one as an error without saving", async () => {
    const slot = await settings([acc("antigravity", "Antigravity", null, unset)]);
    const field = (await slot.findByLabelText("Antigravity")) as HTMLInputElement;
    fireEvent.change(field, { target: { value: "0" } });
    fireEvent.blur(field);
    expect(slot.getByRole("alert").textContent).toBe(en ? "Enter a number above 0" : "Введите число больше 0");
    expect(field.value).toBe("0");
    expect(writes(slot, "config.set")).toEqual([]);
    fireEvent.change(field, { target: { value: "5" } });
    expect(slot.queryByRole("alert")).toBeNull();
    fireEvent.blur(field);
    await waitFor(() => expect(writes(slot, "config.set")).toEqual([{ key: "planMultipliers", value: "antigravity=5" }]));
  });
});

const noStat={value:null,samples:0,partial:false,estimated:false};
const noWaits={cardTime:{shares:null,samples:0,coverage:{partial:false,reasons:[]}},prSummary:{merged:0,openToMergeMs:noStat,changedLines:noStat,changedFiles:noStat,buildMs:noStat,queueMs:noStat,reruns:{total:null,prs:null,samples:0,partial:false}}};

/** The previous period as `delivery.page` sends it: the number of PRs in place of the card and PR rows. */
const earlierPage = <P extends { cards: unknown[]; prs: unknown[] }>({ cards: _cards, prs, ...p }: P) => ({ ...p, prCount: prs.length });

describe.each(LANGS)('Unit economics (%s)', lang => {
  it('selects a tracker, shows sample and partial states, and sorts task rows', async () => {
    const stat=(value:number|null,samples=6,partial=false)=>({value,samples,partial,estimated:false});
    const cov={partial:false,reasons:[]};
    const mkrow=(key:string,usd:number,cycleMs:number,type='task')=>({key,title:'Example',type,closedAt:'2026-11-02T00:00:00.000Z',outcome:'done',reviewCount:2,directCost:cost(usd),cycleMs,cycleCoverage:cov,workMs:3600000,sessionCount:2,coverage:cov,timeSplit:null});
    const period={from:'2026-11-01T00:00:00.000Z',to:'2026-11-04T00:00:00.000Z',available:true,coverage:{partial:true,reasons:['partial']},projectSpend:cost(20,1000,8000,500,{partial:true}),spendGroups:['check','impl','review','lead','manager','other','coordination'].map(role=>({role,total:cost(2),share:{value:.1,partial:false,estimated:false}})),directSpend:cost(12),coordination:cost(8),doneCards:2,fullCostPerDoneCardUsd:10,fullCostCoverage:{...cov,estimated:false},medianDirectUsd:stat(4,2),medianCycleMs:stat(7200000,2),medianWorkMs:stat(3600000,2),medianPrUsd:stat(null,0),reworkShare:{value:.05,partial:false,estimated:false},cards:[mkrow('EXA-1',4,7200000),mkrow('EXA-2',8,3600000),mkrow('EXA-3',100,100,'epic')],...noWaits,prs:[],prCoverage:cov,roles:[{role:'impl',total:cost(9),share:{value:.45,partial:false,estimated:false},sessions:2,medianUsd:stat(1,2,true),p90Usd:stat(2),medianWorkMs:stat(120000),medianLifetimeMs:stat(240000),medianTokens:stat(12000000)}],quality:{firstApprovals:1,reviewed:2,withoutVerdict:0,firstApprovalFraction:.5,rework:cost(1),coverage:cov},losses:null,models:[]};
    const {slot}=await page('week/provider',{'delivery.projects':()=>({projects:[{id:'tracker',name:'Example'}]}),'delivery.page':()=>({version:1,trackerId:'tracker',bbProjectId:'proj_example',sharedSpendPool:false,priceVersion:'1',current:period,previous:earlierPage(period),comparison:{full:0,direct:0,cycle:0,quality:0,closed:0,pr:null},differencesCoverage:{...cov,estimated:false},differences:{projectSpendUsd:0,directSpendUsd:0,coordinationUsd:0,doneCards:0,fullCostPerDoneCardUsd:0,firstApprovalFraction:0,reworkUsd:0}})},lang);
    fireEvent.mouseDown(slot.getByRole('tab',{name:'Unit economics'}),{button:0});
    const trigger=await slot.findByRole('combobox',{name:lang==='ru'?'Проект':'Project'});
    fireEvent.keyDown(trigger,{key:'Enter'});
    fireEvent.keyDown(await within(document.body).findByRole('option',{name:'Example'}),{key:'Enter'});
    await slot.findByText(lang==='ru'?'Данные неполные; фактические расходы могут быть больше.':'Data is incomplete; amounts may be lower than the actual cost.');
    expect(slot.getAllByText(lang==='ru'?'мало данных':'not enough data').length).toBeGreaterThan(0);
    expect(slot.getAllByText(lang==='ru'?'Исполнитель':'Executor').length).toBeGreaterThan(0);
    const chart=slot.getByTitle(lang==='ru'?'Проверка':'Checker');
    expect(chart.getAttribute('style')).toContain('light-dark');
    const coord=slot.getByTitle(lang==='ru'?'Координация':'Coordination');
    expect(coord.getAttribute('style')).toContain('light-dark');
    for(const name of [lang==='ru'?'Менеджер':'Manager',lang==='ru'?'Остальные роли':'Other roles']) {
      const segment=slot.getByTitle(name);
      expect(segment.getAttribute('style')).toContain('light-dark');
      expect(slot.getByText(name).querySelector('span')?.getAttribute('style')).toContain('light-dark');
    }
    expect(trigger.parentElement).toBe(slot.getByRole('tab',{name:lang==='ru'?'Неделя':'Week'}).closest('div.flex.flex-wrap'));

    expect(slot.getByText(/12M/)).toBeTruthy();
    expect(slot.getByText(lang==='ru'?'2 мин':'2 min')).toBeTruthy();
    expect(slot.getAllByLabelText(lang==='ru'?'Данные неполные':'Incomplete data').length).toBeGreaterThan(0);
    expect(slot.queryByText(/EXA-3/)).toBeNull();
    expect(slot.getByRole('link',{name:/EXA-1/}).getAttribute('href')).toBe('/plugins/work-board/work-board/task/EXA-1');
    const cardLink=slot.getByRole('link',{name:/EXA-1/});
    expect(cardLink.closest('td')?.className).toContain('whitespace-normal');
    expect(cardLink.closest('td')?.className).not.toContain('whitespace-nowrap');
    expect(cardLink.closest('td')?.className).not.toContain('text-right');
    const table=cardLink.closest('table')!;
    expect(within(table).getAllByRole('row')[1].textContent).toContain('EXA-2');
    fireEvent.click(within(table).getByRole('button',{name:lang==='ru'?'Срок':'Duration'}));
    expect(within(table).getAllByRole('row')[1].textContent).toContain('EXA-1');
    expect(slot.inspection.rpcCalls).toContainEqual(expect.objectContaining({method:'delivery.page',input:{projectId:'tracker',range:'week'}}));
    fireEvent.mouseDown(slot.getByRole('tab',{name:lang==='ru'?'Расходы':'Expenses'}),{button:0});
    fireEvent.mouseDown(slot.getByRole('tab',{name:'Unit economics'}),{button:0});
    await waitFor(()=>expect(slot.getByRole('combobox',{name:lang==='ru'?'Проект':'Project'}).textContent).toBe('Example'));
  });
  it('explains missing links and expired retention by reason',async()=>{
    const {slot}=await page('week/provider',{
      'delivery.projects':()=>({projects:[{id:'missing',name:'Missing'},{id:'old',name:'Old'}]}),
      'delivery.page':({projectId}:{projectId:string})=>({current:{available:false,coverage:{reasons:[projectId==='missing'?'project_link_missing':'retention_expired']}}}),
    },lang);
    fireEvent.mouseDown(slot.getByRole('tab',{name:'Unit economics'}),{button:0});
    const trigger=await slot.findByRole('combobox',{name:lang==='ru'?'Проект':'Project'});
    for(const [name,message] of [['Missing',lang==='ru'?'У проекта нет связанного проекта bb.':'This tracker has no linked bb project.'],['Old',lang==='ru'?'Данные за этот период не сохранились.':'No data retained for this period.']]) {
      fireEvent.keyDown(trigger,{key:'Enter'});
      fireEvent.keyDown(await within(document.body).findByRole('option',{name}),{key:'Enter'});
      await slot.findByText(message);
    }
  });
  it('does not mark complete approval rates or spend as partial for an unknown role',async()=>{
    const stat={value:4,samples:6,partial:false,estimated:false},cov={partial:true,reasons:['role_unknown']},clean={partial:false,reasons:[]},share={value:.5,partial:false,estimated:false};
    const period={from:'2026-11-01T00:00:00.000Z',to:'2026-11-04T00:00:00.000Z',available:true,coverage:cov,projectSpend:cost(20),directSpend:cost(12),coordination:cost(8),doneCards:6,fullCostPerDoneCardUsd:3,fullCostCoverage:{...clean,estimated:false},medianDirectUsd:{...stat,partial:true},medianCycleMs:stat,medianWorkMs:stat,medianPrUsd:stat,reworkShare:share,spendGroups:[],cards:[],...noWaits,prs:[],prCoverage:clean,roles:[],quality:{firstApprovals:2,reviewed:4,withoutVerdict:2,firstApprovalFraction:.5,rework:cost(1),coverage:cov},losses:null,models:[]};
    const {slot}=await page('week/provider',{'delivery.projects':()=>({projects:[{id:'tracker',name:'Example'}]}),'delivery.page':()=>({current:period,previous:earlierPage(period),comparison:{full:0,direct:0,cycle:0,quality:0,closed:0,pr:0}})},lang);
    fireEvent.mouseDown(slot.getByRole('tab',{name:'Unit economics'}),{button:0});
    const trigger=await slot.findByRole('combobox',{name:lang==='ru'?'Проект':'Project'});fireEvent.keyDown(trigger,{key:'Enter'});fireEvent.keyDown(await within(document.body).findByRole('option',{name:'Example'}),{key:'Enter'});
    const label=await slot.findByText(lang==='ru'?'Принято с первого ревью':'Accepted on first review');
    const text=label.closest('button')!.textContent!;
    expect(text).toContain('50'); expect(text).not.toContain('≥');expect(text).not.toContain(lang==='ru'?'неполные данные':'incomplete');
    expect(slot.queryByText(lang==='ru'?'Данные неполные; фактические расходы могут быть больше.':'Data is incomplete; amounts may be lower than the actual cost.')).toBeNull();
    const direct=slot.getByText(lang==='ru'?'Прямая стоимость карточки':'Direct cost per task').closest('button')!;
    expect(direct.querySelector('.text-2xl')?.textContent).not.toContain(lang==='ru'?'Данные неполные':'Incomplete data');
    expect(direct.textContent).toContain(lang==='ru'?'Данные неполные':'Incomplete data');
  });
  it('explains unavailable Work Board',async()=>{
    const {slot}=await page('week/provider',{'delivery.projects':()=>{throw Error('offline');}},lang);
    fireEvent.mouseDown(slot.getByRole('tab',{name:'Unit economics'}),{button:0});
    await slot.findByText(lang==='ru'?/Вкладка «Расходы» работает без Work Board/:/The Expenses tab works without Work Board/);
  });
});

describe.each(LANGS)('Unit economics waits and PR path (%s)', lang => {
  const ru = lang === 'ru';
  const clean = { partial: false, reasons: [] as string[] };
  const gap = { partial: true, reasons: ['turn_times_incomplete'] };
  const stat = (value: number | null, partial = false) => ({ value, samples: value === null ? 0 : 6, partial, estimated: false });
  const shares = (work: number) => ({ work, ownerWait: .03, pause: .07, other: .9 - work });
  const split = (ownerWaitMs: number, pauseMs: number, otherMs: number) => ({ ownerWaitMs, pauseMs, otherMs, shares: null, coverage: clean });
  const row = (key: string, workMs: number | null, timeSplit: ReturnType<typeof split> | null) => ({ key, title: 'Example', type: 'task', closedAt: '2026-11-02T00:00:00.000Z', outcome: 'done', reviewCount: 1, directCost: cost(1), cycleMs: 7_200_000, cycleCoverage: clean, workMs, sessionCount: 1, coverage: clean, timeSplit });
  const pr = (number: number, over: Record<string, unknown> = {}) => ({ repository: 'owner/repo', number, url: `https://example.com/${number}`, cost: cost(4), split: false, partial: false, cards: [{ key: 'EXA-7', title: 'Search by name' }], openToMergeMs: 18_720_000, additions: 412, deletions: 57, changedFiles: 9, buildMs: 720_000, queueMs: 180_000, reruns: 1, ciPartial: false, ...over });
  const summary = (over: Record<string, unknown> = {}) => ({ merged: 2, openToMergeMs: stat(4_680_000), changedLines: stat(429), changedFiles: stat(10), buildMs: stat(600_000), queueMs: stat(180_000), reruns: { total: 3, prs: 1, samples: 2, partial: false }, ...over });
  const period = (over: Record<string, unknown> = {}) => ({
    from: '2026-11-01T00:00:00.000Z', to: '2026-11-08T00:00:00.000Z', available: true, coverage: clean, fullCostPerDoneCardUsd: 10, fullCostCoverage: { ...clean, estimated: false }, doneCards: 6,
    medianDirectUsd: stat(4), medianCycleMs: stat(7_200_000), medianWorkMs: stat(3_600_000), medianPrUsd: stat(3), prCoverage: clean,
    projectSpend: cost(20), directSpend: cost(12), coordination: cost(8),
    reworkShare: { value: .1, partial: false, estimated: false }, spendGroups: [], roles: [], losses: null, models: [],
    quality: { firstApprovals: 3, reviewed: 6, withoutVerdict: 0, firstApprovalFraction: .5, rework: cost(1), coverage: clean },
    cards: [], cardTime: { shares: shares(.46), samples: 6, coverage: clean }, prs: [], prSummary: summary({ merged: 0 }), ...over,
  });
  async function open(current: ReturnType<typeof period>, previous = period()) {
    const { slot } = await page('week/provider', {
      'delivery.projects': () => ({ projects: [{ id: 'tracker', name: 'Example' }] }),
      'delivery.page': () => ({ current, previous: earlierPage(previous) }),
    }, lang);
    fireEvent.mouseDown(slot.getByRole('tab', { name: 'Unit economics' }), { button: 0 });
    fireEvent.keyDown(await slot.findByRole('combobox', { name: ru ? 'Проект' : 'Project' }), { key: 'Enter' });
    fireEvent.keyDown(await within(document.body).findByRole('option', { name: 'Example' }), { key: 'Enter' });
    await slot.findByText(ru ? 'Куда уходит срок карточки' : 'Where task time goes');
    return slot;
  }
  const percent = (n: number) => new RegExp(`${n}\\s?%`);
  const lessThanMinute = ru ? '<1 мин' : '<1 min';

  it('shows four parts, the earlier work share and the waits of each task, without a PR section', async () => {
    const slot = await open(period({ cards: [row('EXA-1', 0, split(30_000, 0, 3_600_000)), row('EXA-2', null, null)] }), period({ cardTime: { shares: shares(.39), samples: 5, coverage: clean } }));
    for (const [part, label, n] of [['work', ru ? 'Работа агентов' : 'Agent work', 46], ['ownerWait', ru ? 'Ответ владельца' : 'Owner answer', 3], ['pause', ru ? 'Пауза' : 'Pause', 7], ['other', ru ? 'Остальное' : 'Other', 44]] as const) {
      const text = slot.getByTestId(`time-${part}`).textContent!;
      expect(text).toContain(label);
      expect(text).toMatch(percent(n));
    }
    expect(slot.getByTestId('work-share').textContent).toMatch(ru ? /Агенты работают 46\s?% срока карточки, неделей раньше было 39\s?%\./ : /Agents work 46\s?% of task time, a week earlier it was 39\s?%\./);
    const cells = (key: string) => [...slot.getByRole('link', { name: new RegExp(key) }).closest('tr')!.querySelectorAll('td')].slice(3, 7).map(td => td.textContent);
    expect(cells('EXA-1')).toEqual(['0', lessThanMinute, '0', ru ? '1 ч' : '1 h']);
    expect(cells('EXA-2')).toEqual(['—', '—', '—', '—']);
    expect(slot.queryByText(ru ? 'Путь PR' : 'PR path')).toBeNull();
  });

  it('marks a partial split and says when nothing earlier or current is known', async () => {
    const slot = await open(period({ cardTime: { shares: shares(.46), samples: 2, coverage: gap } }), period({ cardTime: { shares: null, samples: 0, coverage: gap } }));
    expect(within(slot.getByTestId('time-work')).getByLabelText(ru ? 'Данные неполные' : 'Incomplete data')).toBeTruthy();
    expect(slot.getByTestId('work-share').textContent).toContain(ru ? 'Неделей раньше: нет данных' : 'A week earlier: no data');
    slot.getByText(ru ? 'Часть работы или пауз могла попасть в «остальное».' : 'Some work or pauses may have ended up in Other.');
  });

  it('shows the PR summary and one row for each merged PR', async () => {
    const slot = await open(period({ prs: [pr(402, { openToMergeMs: null, additions: null, deletions: null, changedFiles: null, buildMs: null, queueMs: null, reruns: null }), pr(421), pr(425, { openToMergeMs: 30_000, buildMs: 0, reruns: 0, ciPartial: true })], prSummary: summary() }));
    slot.getByText(ru ? 'Путь PR' : 'PR path');
    expect(slot.getByTestId('pr-open').textContent).toContain(ru ? '1 ч 18 мин' : '1 h 18 min');
    expect(slot.getByTestId('pr-size').textContent).toContain(ru ? '429 строк10 файлов' : '429 lines10 files');
    expect(slot.getByTestId('pr-ci').textContent).toContain(ru ? 'из них 3 мин ждали машину' : 'of which 3 min waiting for a machine');
    expect(slot.getByTestId('pr-reruns').textContent).toContain(ru ? '3у 1 PR из 2' : '3in 1 of 2 PRs');
    const cells = (n: number) => [...slot.getByRole('link', { name: `#${n}` }).closest('tr')!.querySelectorAll('td')].map(td => td.textContent);
    expect(cells(421)).toEqual(['#421EXA-7 Search by name', ru ? '5 ч 12 мин' : '5 h 12 min', `+412 −57 · 9 ${ru ? 'файлов' : 'files'}`, ru ? '12 мин' : '12 min', '1', ru ? '$4,00' : '$4.00']);
    expect(cells(425).slice(1, 5)).toEqual([lessThanMinute, expect.any(String), '0*', '0*']);
    expect(cells(402).slice(1, 5)).toEqual(['—', '—', '—', '—']);
  });

  it('lists only the current period and tells an unavailable previous PR cost from none', async () => {
    const label = ru ? 'Стоимость PR' : 'PR cost', was = ru ? 'было' : 'was';
    const tile = (slot: Awaited<ReturnType<typeof open>>) => slot.getByText(label).closest('button')!.textContent!;
    const current = period({ cards: [row('EXA-1', 0, null)], prs: [pr(421)], prSummary: summary({ merged: 1 }) });
    const both = await open(current, period({ cards: [row('EXA-9', 0, null)], prs: [pr(9, { cards: [{ key: 'EXA-9', title: 'Earlier' }] })], medianPrUsd: stat(2) }));
    expect(tile(both)).toContain(`${was} ${ru ? '$2,00' : '$2.00'}`);
    const links = both.getAllByRole('link').map(a => a.getAttribute('href')).filter(h => /example\.com|work-board\/task/.test(h!));
    expect(links).toEqual(['https://example.com/421', '/plugins/work-board/work-board/task/EXA-7', '/plugins/work-board/work-board/task/EXA-1']);
    cleanup();
    // PRs merged only in the previous period: the tile stands, the current period has no PR path.
    const earlier = await open(period(), period({ prs: [pr(9)] }));
    expect(tile(earlier)).toContain(ru ? 'нет PR' : 'no PRs');
    expect(tile(earlier)).toContain(`${was} ${ru ? '$3,00' : '$3.00'}`);
    expect(earlier.queryByText(ru ? 'Путь PR' : 'PR path')).toBeNull();
    cleanup();
    expect(tile(await open(current, period()))).toContain(`${was} ${ru ? 'нет PR' : 'no PRs'}`);
    cleanup();
    expect(tile(await open(current, period({ available: false, doneCards: null })))).toContain(`${was} ${ru ? 'нет данных' : 'no data'}`);
  });

  it('keeps the rest of the PR path when there are no build times', async () => {
    const slot = await open(period({ prs: [pr(421, { buildMs: null, queueMs: null, reruns: null })], prSummary: summary({ merged: 1, buildMs: stat(null, true), queueMs: stat(null, true), reruns: { total: null, prs: null, samples: 0, partial: true } }) }));
    expect(slot.getByTestId('pr-ci').textContent).toContain(ru ? 'нет данных' : 'no data');
    expect(slot.getByTestId('pr-ci').textContent).toContain(ru ? 'CI Dashboard выключен' : 'CI Dashboard is off');
    expect(slot.getByTestId('pr-reruns').textContent).toContain('—');
    expect(slot.getByTestId('pr-open').textContent).toContain(ru ? '1 ч 18 мин' : '1 h 18 min');
  });
});

describe.each(LANGS)('Unit economics losses and models (%s)', lang => {
  const ru = lang === 'ru';
  const clean = { partial: false, reasons: [] as string[] };
  const stat = (value: number | null) => ({ value, samples: 10, partial: false, estimated: false });
  const usd = (n: string) => `$${ru ? n.replace('.', ',') : n}`;
  const losses = (canceled: number | null, cards: number, failed: { usd: number | null; sessions: number } | null) => ({
    canceled: { cost: cost(canceled), cards }, failed: failed && { cost: cost(failed.usd), sessions: failed.sessions },
  });
  const model = (role: string, name: string, sessions: number, over: Record<string, unknown> = {}) => ({
    role, model: name, sessions, medianUsd: stat(2.54), medianWorkMs: stat(2_040_000), reviewed: null, firstApprovals: null, firstApprovalFraction: null, ...over,
  });
  const period = (over: Record<string, unknown>) => ({
    from: '2026-11-01T00:00:00.000Z', to: '2026-11-08T00:00:00.000Z', available: true, coverage: clean, fullCostPerDoneCardUsd: 10, fullCostCoverage: { ...clean, estimated: false }, doneCards: 6,
    medianDirectUsd: stat(4), medianCycleMs: stat(7_200_000), medianWorkMs: stat(3_600_000), medianPrUsd: stat(3), prCoverage: clean,
    projectSpend: cost(20), directSpend: cost(12), coordination: cost(8),
    reworkShare: { value: .1, partial: false, estimated: false }, spendGroups: [], cards: [], roles: [], ...noWaits, prs: [],
    quality: { firstApprovals: 3, reviewed: 6, withoutVerdict: 0, firstApprovalFraction: .5, rework: cost(1), coverage: clean }, losses: null, models: [], ...over,
  });
  async function open(current: ReturnType<typeof period>, previous: ReturnType<typeof period>) {
    const { slot } = await page('week/provider', {
      'delivery.projects': () => ({ projects: [{ id: 'tracker', name: 'Example' }] }),
      'delivery.page': () => ({ current, previous: earlierPage(previous) }),
    }, lang);
    fireEvent.mouseDown(slot.getByRole('tab', { name: 'Unit economics' }), { button: 0 });
    fireEvent.keyDown(await slot.findByRole('combobox', { name: ru ? 'Проект' : 'Project' }), { key: 'Enter' });
    fireEvent.keyDown(await within(document.body).findByRole('option', { name: 'Example' }), { key: 'Enter' });
    await slot.findByText(ru ? 'Потери' : 'Losses');
    const block = (title: string) => slot.getByText(title).closest('div')!.textContent!;
    return { slot, canceled: () => block(ru ? 'Отменённые карточки' : 'Canceled cards'), failed: () => block(ru ? 'Сессии, остановленные ошибкой' : 'Sessions stopped by an error') };
  }

  it('shows both losses and each model with its sessions and quality', async () => {
    const view = await open(period({
      losses: losses(202.49, 16, { usd: 3.95, sessions: 2 }),
      models: [
        model('executor', 'model-a', 58, { reviewed: 34, firstApprovals: 13, firstApprovalFraction: 13 / 34 }),
        model('executor', 'model-b', 6, { medianUsd: null, medianWorkMs: null, reviewed: 2 }),
        model('review', 'model-c', 43),
      ],
    }), period({ losses: losses(573.5, 17, { usd: 1.66, sessions: 3 }) }));
    expect(view.canceled()).toContain(usd('202.49'));
    expect(view.canceled()).toContain(ru ? `16 карточек. Неделей раньше ${usd('573.50')} и 17` : `16 cards. A week earlier ${usd('573.50')} and 17`);
    expect(view.failed()).toContain(ru ? `2 сессии. Неделей раньше ${usd('1.66')} и 3` : `2 sessions. A week earlier ${usd('1.66')} and 3`);
    view.slot.getByText(ru ? 'Сравнение не прямое: сложные карточки чаще достаются сильным моделям.' : 'The comparison is not direct: harder cards more often go to stronger models.');
    const row = (name: string) => view.slot.getByText(name).closest('tr')!.textContent!;
    expect(row('model-a')).toContain('58');
    expect(row('model-a')).toContain(ru ? '(13 из 34)' : '(13 of 34)');
    expect(row('model-a')).toContain(usd('2.54'));
    expect(row('model-b')).toBe(`model-b6${ru ? 'Мало данных для вывода' : 'Not enough data for a conclusion'}`);
    expect(row('model-c')).toContain(ru ? 'не измеряется' : 'not measured');
    expect(row('model-c')).toContain(usd('2.54'));
  });

  it('gives the previous approval share its review count and compares rework only with a window that records a rejection', async () => {
    const earlier = { firstApprovals: 0, reviewed: 2, withoutVerdict: 0, firstApprovalFraction: 0, coverage: clean };
    const view = await open(period({ fullCostCoverage: { partial: true, reasons: ['project_spend_partial'], estimated: true } }), period({ quality: { ...earlier, rework: cost(1) }, codeRejections: 0 }));
    const tile = (label: string) => view.slot.getByText(label).closest('button')!.textContent!;
    expect(tile(ru ? 'Принято с первого ревью' : 'Accepted on first review')).toContain('(0 / 2)');
    expect(tile(ru ? 'Полная стоимость карточки' : 'Full cost per task')).toContain(`≥ ${usd('10.00')}`);
    const rework = view.slot.getByText(ru ? 'Из них переделки' : 'Of which rework').closest('div')!.textContent!;
    expect(rework).toContain(ru ? 'Предыдущий период до того же момента: нет данных' : 'Previous period up to the same moment: no data');
    cleanup();
    const recorded = await open(period({}), period({ codeRejections: 1 }));
    expect(recorded.slot.getByText(ru ? 'Из них переделки' : 'Of which rework').closest('div')!.textContent).toContain(`${ru ? 'момента' : 'moment'}: ${usd('1.00')}`);
  });

  it('shows no losses, unknown thread states and nothing to compare', async () => {
    const view = await open(period({ losses: losses(0, 0, null) }), period({}));
    expect(view.canceled()).toContain(usd('0.00'));
    expect(view.canceled()).toContain(ru ? 'Отменённых карточек с расходами нет. Неделей раньше: нет данных' : 'No canceled cards with spend. A week earlier: no data');
    expect(view.failed()).toContain(ru ? '—Не удалось узнать состояние сессий. Остальной раздел работает' : '—Could not learn the state of sessions. The rest of the section works');
    view.slot.getByText(ru ? 'Сравнивать нечего' : 'Nothing to compare');
  });

  it('keeps the known count of an unpriced loss and marks an estimated median', async () => {
    const view = await open(period({
      losses: losses(null, 16, { usd: null, sessions: 2 }),
      models: [model('review', 'model-c', 43, { medianUsd: { ...stat(2.54), estimated: true } })],
    }), period({ losses: losses(null, 17, { usd: null, sessions: 3 }) }));
    expect(view.canceled()).toContain(ru ? '—Данные неполные. 16 карточек. Неделей раньше: —. Данные неполные. 17 карточек' : '—Incomplete data. 16 cards. A week earlier: —. Incomplete data. 17 cards');
    expect(view.failed()).toContain(ru ? '—Данные неполные. 2 сессии. Неделей раньше: —. Данные неполные. 3 сессии' : '—Incomplete data. 2 sessions. A week earlier: —. Incomplete data. 3 sessions');
    expect(view.slot.getByText('model-c').closest('tr')!.textContent).toContain(`~ ${usd('2.54')}`);
  });

  it('keeps an unknown amount apart from zero', async () => {
    const view = await open(period({ losses: losses(null, 0, { usd: null, sessions: 0 }) }), period({ losses: losses(null, 0, null) }));
    for (const text of [view.canceled(), view.failed()]) {
      expect(text).toContain(ru ? '—Данные неполные' : '—Incomplete data');
      expect(text).not.toContain('$');
    }
  });
});

describe.each(LANGS)('Unit economics trend window (%s)', lang => {
  const ru = lang === 'ru';
  const clean = { partial: false, reasons: [] as string[] };
  const stat = (value: number | null, samples = 6, partial = false) => ({ value, samples, partial, estimated: false });
  const none = stat(null, 0);
  // The current cutoff is not noon.
  const CUT = new Date(2026, 10, 29, 9, 17).toISOString();
  const period = (week: number, over: Record<string, unknown> = {}) => ({
    from: new Date(2026, 10, 23 - 7 * week).toISOString(), to: week ? new Date(2026, 10, 29 - 7 * week, 9, 17).toISOString() : CUT,
    available: true, coverage: clean, fullCostPerDoneCardUsd: 10 + week, fullCostCoverage: { ...clean, estimated: false }, doneCards: 6,
    medianDirectUsd: stat(4), medianCycleMs: stat(7_200_000), medianWorkMs: stat(3_600_000), medianPrUsd: stat(3), prCoverage: clean,
    projectSpend: cost(20), directSpend: cost(12), coordination: cost(8),
    reworkShare: { value: .1, partial: false, estimated: false }, spendGroups: [], cards: [], roles: [], losses: null, models: [], ...noWaits,
    prs: [{ repository: 'owner/repo', number: 1, url: 'https://example.com/1', cost: cost(3), split: false, partial: false, cards: [], openToMergeMs: null, additions: null, deletions: null, changedFiles: null, buildMs: null, queueMs: null, reruns: null, ciPartial: false }],
    quality: { firstApprovals: 3, reviewed: 6, withoutVerdict: 0, firstApprovalFraction: .5, rework: cost(1), coverage: clean }, ...over,
  });
  const past = (week: number, over: Record<string, unknown> = {}) => {
    const { prs, ...p } = period(week, over);
    return { prCount: prs.length, ...p };
  };
  const full = ru ? 'Полная стоимость карточки' : 'Full cost per task';
  const usd = (n: string) => `$${ru ? n.replace('.', ',') : n}`;

  async function open(current = period(0), previous = period(1), periods = [past(2), past(3), past(4)], timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
    const view = await page('week/provider', {
      'delivery.projects': () => ({ projects: [{ id: 'tracker', name: 'Example' }] }),
      'delivery.page': () => ({ current, previous: earlierPage(previous), timeZone }),
      'delivery.trend': () => ({ periods }),
    }, lang);
    fireEvent.mouseDown(view.slot.getByRole('tab', { name: 'Unit economics' }), { button: 0 });
    const trigger = await view.slot.findByRole('combobox', { name: ru ? 'Проект' : 'Project' });
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.keyDown(await within(document.body).findByRole('option', { name: 'Example' }), { key: 'Enter' });
    await view.slot.findByText(full);
    const tile = (label: string) => view.slot.getAllByText(label).map(e => e.closest('button')).find(Boolean)!;
    const calls = () => view.slot.inspection.rpcCalls.filter(c => c.method === 'delivery.trend');
    return { ...view, tile, calls };
  }
  const dialog = () => within(document.body).getByRole('dialog');
  const columns = () => [...dialog().querySelectorAll<HTMLButtonElement>('[data-column]')];
  const head = () => within(dialog()).getByTestId('trend-head').textContent!;
  const ready = (n: number) => waitFor(() => expect(columns()).toHaveLength(n));

  // jsdom has no layout: the classes that hold the window inside a short page are what can be checked.
  it('scrolls inside the height the page leaves it', async () => {
    const user = userEvent.setup();
    const { tile } = await open();
    await user.click(tile(ru ? 'Стоимость PR' : 'PR cost'));
    expect(dialog().className).toContain('max-h-[var(--radix-popover-content-available-height)]');
    expect(dialog().className).toContain('overflow-y-auto');
  });

  it('computes the series only on a click and agrees with the tile', async () => {
    const user = userEvent.setup();
    const { tile, calls } = await open();
    expect(calls()).toHaveLength(0);
    await user.click(tile(full));
    await ready(5);
    expect(calls()).toEqual([expect.objectContaining({ input: { projectId: 'tracker', range: 'week', to: CUT } })]);
    // The last past column is the tile's "was".
    expect(tile(full).textContent).toContain(`${ru ? 'было' : 'was'} ${usd('11.00')}`);
    expect(columns()[3]!.getAttribute('aria-label')).toContain(usd('11.00'));
    expect(columns()[4]!.getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).not.toBe(columns()[0]);
    await waitFor(() => expect(document.activeElement).toBe(dialog()));
    const time = new Intl.DateTimeFormat(ru ? 'ru-RU' : 'en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(CUT));
    expect(time).not.toBe('12:00');
    expect(dialog().textContent).toContain(ru ? `взят до ${time}` : `up to ${time}`);
    expect(within(dialog()).getByTestId('trend-line')).toBeTruthy();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(within(document.body).queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(tile(full));
    expect(calls()).toHaveLength(1);
  });

  it("names the days and the cutoff in the server's time zone, not the browser's", async () => {
    const user = userEvent.setup();
    // UTC+14: midnight and noon of 24 December there are both still 23 December in any browser west of it.
    const today = period(0, { from: '2026-12-23T10:00:00.000Z', to: '2026-12-23T22:00:00.000Z' });
    const yesterday = period(0, { from: '2026-12-22T10:00:00.000Z', to: '2026-12-22T22:00:00.000Z' });
    const { tile } = await open(today, yesterday, [], 'Pacific/Kiritimati');
    await user.click(tile(full));
    await ready(2);
    const date = new Intl.DateTimeFormat(ru ? 'ru-RU' : 'en-US', { day: '2-digit', month: '2-digit', timeZone: 'UTC' }).format(Date.UTC(2026, 11, 24));
    // The mocked page serves the week range, so a column is named by both of its ends.
    expect(columns()[1]!.getAttribute('aria-label')!.split(': ')[0]).toBe(`${date} – ${date}`);
    expect(head()).toContain(`${date} – ${date}`);
    expect(dialog().textContent).toContain(ru ? 'взят до 12:00' : 'up to 12:00');
  });

  it('selects an older column by focus and by touch', async () => {
    const user = userEvent.setup();
    const { tile } = await open();
    await user.click(tile(full));
    await ready(5);
    const current = head();
    fireEvent.focus(columns()[2]!);
    expect(head()).toContain(usd('12.00'));
    expect(head()).toContain(ru ? '−8\u00a0%' : '−8%');
    await user.pointer({ keys: '[TouchA]', target: columns()[1]! });
    expect(head()).toContain(usd('13.00'));
    const dates = columns()[1]!.getAttribute('aria-label')!.split(': ')[0]!;
    expect(head()).toContain(dates);
    expect(current).not.toContain(dates);
    expect(columns()[1]!.getAttribute('aria-pressed')).toBe('true');
  });

  it('opens with Enter and with touch, and shows the calculation hint on keyboard focus', async () => {
    const user = userEvent.setup();
    const { tile, slot } = await open();
    expect(tile(full).querySelector('button, a, [tabindex]')).toBeNull();
    fireEvent.keyDown(document.body, { key: 'Tab' });
    tile(full).focus();
    expect((await slot.findByRole('tooltip')).textContent).toContain(ru ? 'Все расходы проекта' : 'Project spend');
    await user.keyboard('{Enter}');
    await ready(5);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(within(document.body).queryByRole('dialog')).toBeNull());
    await user.pointer({ keys: '[TouchA]', target: tile(full) });
    await ready(5);
  });

  it('opens as a sheet on a phone and computes nothing after closing', async () => {
    window.matchMedia = ((query: string) => ({ matches: query === '(max-width: 767px)', media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
    try {
      const user = userEvent.setup();
      const { tile, calls } = await open();
      expect(calls()).toHaveLength(0);
      await user.click(tile(full));
      await ready(5);
      expect(dialog().hasAttribute('data-persistent-drawer-content')).toBe(true);
      await user.keyboard('{Escape}');
      await waitFor(() => expect(tile(full).getAttribute('aria-expanded')).toBe('false'));
      expect(calls()).toHaveLength(1);
    } finally { delete (window as { matchMedia?: unknown }).matchMedia; }
  });

  it('shows the same words or number on the tile and in the chart', async () => {
    const user = userEvent.setup();
    const words = ru ? { noData: 'нет данных', noPrs: 'нет PR', few: 'мало данных', part: 'данные неполные', tile: 'Данные неполные' }
      : { noData: 'no data', noPrs: 'no PRs', few: 'not enough data', part: 'incomplete data', tile: 'Incomplete data' };
    const pr = ru ? 'Стоимость PR' : 'PR cost', closed = ru ? 'Закрыто задач' : 'Tasks closed';
    const { tile } = await open(
      period(0, { medianPrUsd: stat(3, 6, true), doneCards: 0, fullCostPerDoneCardUsd: null }),
      period(1, { prs: [], medianPrUsd: none }),
      [past(2, { prs: [], medianPrUsd: none, prCoverage: { partial: true, reasons: ['pr_state_unknown'] } }), past(3, { medianPrUsd: none }),
        past(4, { medianPrUsd: stat(3, 2) }), past(5, { available: false, doneCards: null, prs: [], medianPrUsd: none })],
    );
    expect(tile(pr).textContent).toContain(usd('3.00'));
    expect(tile(pr).textContent).toContain(words.tile);
    expect(tile(pr).textContent).toContain(`${ru ? 'было' : 'was'} ${words.noPrs}`);
    await user.click(tile(pr));
    await ready(6);
    const labels = () => columns().map(c => c.getAttribute('aria-label')!.replace(/^[^:]+: /, '').split(', ')[0]);
    expect(labels()).toEqual([words.noData, words.few, words.noData, words.noData, words.noPrs, usd('3.00')]);
    expect(columns()[5]!.getAttribute('aria-label')).toContain(words.part);
    expect(head()).toContain(words.part);
    expect(columns().map(c => !!c.querySelector('[data-bar]'))).toEqual([false, false, false, false, false, true]);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(within(document.body).queryByRole('dialog')).toBeNull());
    expect(tile(closed).querySelector('.text-2xl')!.textContent).toBe('0');
    await user.click(tile(closed));
    await ready(6);
    expect(labels()).toEqual([words.noData, '6', '6', '6', '6', '0']);
  });

  it('keeps the two known periods when the series cannot be read', async () => {
    const user = userEvent.setup();
    const view = await page('week/provider', {
      'delivery.projects': () => ({ projects: [{ id: 'tracker', name: 'Example' }] }),
      'delivery.page': () => ({ current: period(0), previous: earlierPage(period(1)), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
      'delivery.trend': () => { throw Error('offline'); },
    }, lang);
    fireEvent.mouseDown(view.slot.getByRole('tab', { name: 'Unit economics' }), { button: 0 });
    const trigger = await view.slot.findByRole('combobox', { name: ru ? 'Проект' : 'Project' });
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.keyDown(await within(document.body).findByRole('option', { name: 'Example' }), { key: 'Enter' });
    await user.click((await view.slot.findByText(full)).closest('button')!);
    await within(document.body).findByText(ru ? 'Не удалось прочитать расходы за период.' : 'Could not read usage for this period.', {}, { timeout: 10_000 });
    expect(columns()).toHaveLength(2);
  });
});

// The Unit economics case: blocks that come and go with the data (notes, PR path) stay out of the skeleton.
describe("loading skeleton", () => {
  const gated = <T,>(value: () => T) => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    return { release: () => release(), handler: async () => { await gate; return value(); } };
  };
  // What places a block: its own classes and those of the grids and wrapping rows in it.
  const layout = (root: Element) => [...root.children].map((block) => ({
    block: block.className.replace(" transition-opacity", ""),
    grids: [block, ...block.querySelectorAll(".grid, .flex-wrap")].filter((el) => el.matches(".grid, .flex-wrap")).map((el) => el.className),
  }));

  it("repeats the tiles and the chart of Expenses", async () => {
    const data = gated(() => summary({ range: "week", by: "provider" }));
    const { slot } = await page("week/provider", { summary: data.handler });
    // The compaction block waits on the same summary and shows its own placeholder below.
    const skeleton = (await slot.findAllByTestId("skeleton"))[0]!;
    const before = layout(skeleton), tiles = skeleton.querySelector(".grid")!.children.length;
    // Token mix and Activity stand below Limits, each in its own card.
    const lower = slot.getByTestId("skeleton-lower");
    const pair = lower.className, cards = [...lower.children].map((card) => card.className);
    expect(cards).toHaveLength(2);
    expect(lower.children[1]!.querySelectorAll("[data-row]")).toHaveLength(7);
    data.release();
    const money = await slot.findByText(L.en.money);
    const loaded = money.closest(".space-y-4")!;
    const loadedPair = slot.getByRole("heading", { name: L.en.mixTitle }).closest(".grid")!;
    expect(loadedPair.className).toBe(`${pair} transition-opacity`);
    expect([...loadedPair.children].map((card) => card.className)).toEqual(cards);
    // The chart's legend row wraps in both; the loaded one also holds the legend lists.
    expect(before.map((b) => b.block)).toEqual(layout(loaded).map((b) => b.block));
    expect(before[0]).toEqual(layout(loaded)[0]);
    expect(before[1]!.grids[0]).toBe(layout(loaded)[1]!.grids[0]);
    expect(loaded.querySelector(".grid")!.children).toHaveLength(tiles);
  });

  it("draws two Activity rows for the day range and drops the placeholders when the read fails", async () => {
    let fail = () => {};
    const gate = new Promise<never>((_, reject) => { fail = () => reject(new Error("offline")); });
    const { slot } = await page("day/provider", { summary: () => gate });
    const lower = await slot.findByTestId("skeleton-lower");
    expect(lower.children[1]!.querySelectorAll("[data-row]")).toHaveLength(2);
    fail();
    await waitFor(() => expect(slot.queryByTestId("skeleton-lower")).toBeNull());
  });

  it("repeats the blocks of Unit economics", async () => {
    const clean = { partial: false, reasons: [] as string[] };
    const stat = { value: 4, samples: 6, partial: false, estimated: false };
    const share = { value: .4, partial: false, estimated: false };
    const period = {
      from: "2026-11-01T00:00:00.000Z", to: "2026-11-08T00:00:00.000Z", available: true, coverage: clean, fullCostPerDoneCardUsd: 10, fullCostCoverage: { ...clean, estimated: false }, doneCards: 6,
      medianDirectUsd: stat, medianCycleMs: stat, medianWorkMs: stat, medianPrUsd: stat, prCoverage: clean, projectSpend: cost(20), directSpend: cost(12), coordination: cost(8),
      reworkShare: share, spendGroups: [], roles: [], losses: null, models: [], cards: [], prs: [], cardTime: { shares: { work: .5, ownerWait: .1, pause: .1, other: .3 }, samples: 6, coverage: clean },
      quality: { firstApprovals: 3, reviewed: 6, withoutVerdict: 0, firstApprovalFraction: .5, rework: cost(1), coverage: clean },
    };
    const data = gated(() => ({ current: period, previous: earlierPage(period) }));
    const { slot } = await page("week/provider", {
      "delivery.projects": () => ({ projects: [{ id: "tracker", name: "Example" }] }),
      "delivery.page": data.handler,
    });
    fireEvent.mouseDown(slot.getByRole("tab", { name: "Unit economics" }), { button: 0 });
    fireEvent.keyDown(await slot.findByRole("combobox", { name: "Project" }), { key: "Enter" });
    fireEvent.keyDown(await within(document.body).findByRole("option", { name: "Example" }), { key: "Enter" });
    const skeleton = await slot.findByTestId("skeleton");
    const before = layout(skeleton), tiles = skeleton.firstElementChild!.children.length;
    data.release();
    const loaded = (await slot.findByText("Losses")).closest(".space-y-4")!;
    expect(before).toEqual(layout(loaded));
    expect(loaded.firstElementChild!.children).toHaveLength(tiles);
  });
});
