// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen as documentScreen, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { ExperimentalPanelTabs, PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import type { ComponentType } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { configSchema, methods, rpcContract, type BoardLink, type Entry, type Proposal, type ReviewRound, type ReviewSummary } from "./contract";
import { cardPath, hiddenColumnsPath, proposalPath, reviewRunsPath } from "./paths";
import { workBoardKeyFromLink, workBoardTaskTab } from "./work-board-task-link";
import { proposalMissingMessage } from "./errors";
import { journalPanelTab } from "./journal-panel";
import { defaultColumns } from "./status-display";
import type { BoardColumnDisplay } from "./board-display-contract";

Element.prototype.scrollIntoView ??= () => {};
vi.stubGlobal("ResizeObserver", class {
  observe() {}
  unobserve() {}
  disconnect() {}
});

const lastRouteKey = "bb-process-journal:last-route";
const panelModeKey = "bb-process-journal:panel-mode";
const lastProposalKey = "bb-process-journal:last-panel-proposal";
const initialMatchMedia = window.matchMedia;
afterEach(() => {
  cleanup();
  window.sessionStorage.removeItem(lastRouteKey);
  window.sessionStorage.removeItem(panelModeKey);
  window.sessionStorage.removeItem(lastProposalKey);
  window.matchMedia = initialMatchMedia;
});

async function openSelect(trigger: HTMLElement) {
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  return within(await documentScreen.findByRole("listbox"));
}

async function selectOption(trigger: HTMLElement, name: string) {
  fireEvent.click((await openSelect(trigger)).getByRole("option", { name }));
}
const app = await loadPluginApp(() => import("./app"));
const projectId = "proj_example", managerId = "thr_example", other = "thr_other";
const now = Date.now();
const project = { id: projectId, name: "Example project", timeZone: "UTC", incidentOnly: false,
  managers: [{ id: managerId, name: "Release manager", reachable: true }, { id: other, name: "Quality manager", reachable: true }] };
const entry: Entry = { id: "entry_example", projectId, title: "Missed approval", failure: "No approval before release",
  gap: "The checklist accepted a pending approval", links: [], revision: 1, createdAt: now, createdBy: managerId };
const proposal: Proposal = { id: "proposal_example", entryId: entry.id, projectId, title: "Require approval", hypothesis: "Require review before release",
  rollbackCondition: "Review time exceeds the limit", links: [], metric: { definition: "Count misses", unit: "misses", baseline: 2, target: 0 },
  managerId, state: "measuring", checkAt: now - 10000, deadlineAt: now - 2000, revision: 4, obligation: 3, createdAt: now, updatedAt: now };
const row = { entry, proposal };
const review: ReviewSummary = { reviewerId: "thr_reviewer", generation: 1, legacy: false,
  hypothesis: { version: 1, status: "approved" }, result: { version: 1, status: "approved" } };
const kept = { ...proposal, id: "proposal_kept", state: "kept" as const, title: "Keep the release checklist", checkAt: null };
function page(raw: unknown) {
  const input = methods.list.input.parse(raw);
  return {
    items: [
      { ...row, nextAt: proposal.checkAt!, overdue: true, review },
      { ...row, proposal: kept, nextAt: now, overdue: false },
    ].filter(item => !input.state || item.proposal.state === input.state),
    nextOffset: input.state === "measuring" && !input.offset ? 25 : null,
    timeZone: "UTC",
    ...(input.withTotal ? { total: input.state === "measuring" ? 26 : 1 } : {}),
  };
}
const fixture = () => ({
  projects: () => [project],
  "config.get": vi.fn(() => ({ revision: 0, columns: null as BoardColumnDisplay[] | null })),
  list: vi.fn(page),
  digest: () => ({ applied: 1, kept: 0, reverted: 0, overdue: 1 }),
  "proposal.detail": vi.fn(() => ({ ...row, nextBefore: null, links: [] as BoardLink[], managerReachable: true, measured: true, measurementSpec: "current", review,
    events: [{ seq: 1, at: now, actor: managerId, kind: "measurement:manual", message: "Manual observation",
      observation: { value: 0, note: "**Verified evidence**" }, unit: "misses", measurementSpec: "current" }] })),
  "proposal.update": vi.fn(() => ({ ...proposal, managerId: other, revision: 5 })),
  "proposal.transition": vi.fn(() => ({ ...proposal, state: "kept" as const, revision: 6 })),
});

it("shows a read-only entry with its pending translation and on-demand audit history", async () => {
  const newTitle = "Revisión omitida";
  const rpc = { ...fixture(),
    "entry.history": vi.fn(() => ({ nextBeforeRevision: null, items: [{ revision: 2, at: now, actor: managerId,
      field: "title", previous: entry.title, value: newTitle, translation: true }],
      pendingTranslation: { baseRevision: 1, revision: 2, before: { title: entry.title, failure: entry.failure, gap: entry.gap, links: [] } } })) };
  rpc["proposal.detail"].mockReturnValue({
    ...rpc["proposal.detail"](), entry: { ...entry, title: newTitle, revision: 2, translationPending: true },
  });
  const screen = renderSlot(app.navPanels[0], { subPath: `${projectId}/${proposal.id}` }, { experimental_rpcContract: rpcContract, rpc });
  const section = within(await screen.findByRole("region", { name: "Process failure" }));
  expect(section.getByRole("heading", { name: newTitle })).toBeTruthy();
  expect(section.getByText(entry.failure)).toBeTruthy();
  expect(section.getByText(entry.gap)).toBeTruthy();
  expect(section.queryByRole("button", { name: /^Edit/ })).toBeNull();
  expect(section.queryAllByRole("textbox")).toHaveLength(0);
  expect(section.getByRole("status").textContent).toContain("Translation pending");
  expect(rpc["entry.history"]).not.toHaveBeenCalled();
  fireEvent.click(section.getByText("Entry history"));
  const comparison = within(await section.findByRole("region", { name: "Pending translation comparison" }));
  expect(comparison.getByText(entry.title)).toBeTruthy();
  expect(comparison.getByText(newTitle)).toBeTruthy();
  expect(rpc["entry.history"]).toHaveBeenCalledWith(expect.objectContaining({ projectId, entryId: entry.id, limit: 25 }));
});

it("opens the existing proposal URL as its own page with the entry, observations and revision-checked actions", async () => {
  const rpc = fixture();
  const screen = renderSlot(app.navPanels[0], { subPath: `${projectId}/${proposal.id}` }, { experimental_rpcContract: rpcContract, rpc });
  expect(await screen.findByRole("region", { name: "Proposal detail" })).toBeTruthy();
  expect(screen.queryByRole("combobox", { name: "Project" })).toBeNull();
  expect(screen.getByRole("link", { name: "Back to board" })).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Status columns" })).toBeNull();
  expect(rpc.list).not.toHaveBeenCalled();
  const failure = within(await screen.findByRole("region", { name: "Process failure" }));
  expect(failure.getByRole("heading", { name: entry.title })).toBeTruthy();
  expect(failure.getByRole("heading", { name: "Process gap" })).toBeTruthy();
  const fix = within(screen.getByRole("region", { name: "Fix hypothesis" }));
  expect(fix.getByRole("heading", { name: "Rollback condition" })).toBeTruthy();
  const metrics = within(screen.getByRole("region", { name: "Metric" }));
  expect(metrics.getByText("misses")).toBeTruthy();
  expect(metrics.getAllByRole("term").map(term => term.textContent)).toEqual(["Baseline", expect.stringMatching(/^Latest · /), "Target"]);
  expect(metrics.getAllByRole("definition").map(value => value.textContent)).toEqual(["2", "0", "0"]);
  expect(metrics.getByText(/Verified evidence/)).toBeTruthy();
  const timeline = within(screen.getByRole("region", { name: "Timeline" }));
  expect(timeline.getByRole("textbox", { name: "Comment" })).toBeTruthy();
  await selectOption(screen.getByRole("combobox", { name: "Assigned manager" }), "Quality manager");
  await waitFor(() => expect(rpc["proposal.update"]).toHaveBeenCalledWith(expect.objectContaining({
    projectId, proposalId: proposal.id, revision: 4, patch: { managerId: other },
  })));
  fireEvent.click(within(screen.getByRole("region", { name: "Decision" })).getByRole("button", { name: "Keep" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Reason" }), { target: { value: "The metric met its target" } });
  fireEvent.click(screen.getByRole("button", { name: "Confirm keep" }));
  await waitFor(() => expect(rpc["proposal.transition"]).toHaveBeenCalledWith(expect.objectContaining({
    proposalId: proposal.id, revision: 4, transition: { state: "kept", reason: "The metric met its target" },
  })));
});

it("leaves out the metric tiles that have no value", async () => {
  const rpc = fixture();
  const detail = rpc["proposal.detail"]();
  rpc["proposal.detail"].mockReturnValue({ ...detail,
    proposal: { ...proposal, metric: { definition: "Count misses", unit: "misses" } as Proposal["metric"] },
    events: [{ ...detail.events[0]!, observation: { note: "Qualitative only" } as { value: number; note: string } }] });
  const screen = renderSlot(app.navPanels[0], { subPath: `${projectId}/${proposal.id}` }, { experimental_rpcContract: rpcContract, rpc });
  const metric = within(await screen.findByRole("region", { name: "Metric" }));
  expect(metric.getByText("Qualitative only")).toBeTruthy();
  expect(metric.queryAllByRole("term")).toHaveLength(0);
});

it("shows the latest value of the current metric only, also after an earlier metric is restored", async () => {
  const rpc = fixture();
  const detail = rpc["proposal.detail"]();
  const at = (seq: number, measurementSpec: string, value: number) =>
    ({ ...detail.events[0]!, seq, measurementSpec, observation: { value } as (typeof detail.events)[number]["observation"] });
  // Metric A was measured, then B; the server says which one is current.
  const events = [at(2, "b", 9), at(1, "a", 4)];
  for (const [measured, measurementSpec, latest] of [[true, "b", "9"], [true, "a", "4"], [false, "c", undefined]] as const) {
    rpc["proposal.detail"].mockReturnValue({ ...detail, measured, measurementSpec, events });
    const screen = renderSlot(app.navPanels[0], { subPath: `${projectId}/${proposal.id}` }, { experimental_rpcContract: rpcContract, rpc });
    const metric = within(await screen.findByRole("region", { name: "Metric" }));
    expect(metric.getAllByRole("definition").map(node => node.textContent)).toEqual(latest ? ["2", latest, "0"] : ["2", "0"]);
    cleanup();
  }
});

it("reads an older page for the latest value without adding it to the Timeline", async () => {
  const rpc = fixture();
  const detail = rpc["proposal.detail"]();
  const first = { ...detail, nextBefore: 7 as number | null,
    events: [{ seq: 7, at: now, actor: managerId, kind: "comment", message: "Newer comment" } as (typeof detail.events)[number]] };
  const second = { ...detail, nextBefore: null, events: [{ ...detail.events[0]!, seq: 1, message: "Old measurement" }] };
  rpc["proposal.detail"].mockImplementation(((input: { before?: number }) => input.before === 7 ? second : first) as never);
  const screen = renderSlot(app.navPanels[0], { subPath: `${projectId}/${proposal.id}` }, { experimental_rpcContract: rpcContract, rpc });
  const metric = within(await screen.findByRole("region", { name: "Metric" }));
  await waitFor(() => expect(metric.getAllByRole("term").map(term => term.textContent))
    .toEqual(["Baseline", expect.stringMatching(/^Latest · /), "Target"]));
  expect(screen.queryByText("Old measurement")).toBeNull();
  expect(screen.getByRole("button", { name: "Older timeline entries" })).toBeTruthy();
});

it("shows short local evidence keys and keeps ordinary links and linked fixes working", async () => {
  const rpc = fixture();
  const external = "https://example.com/report";
  const plan = `https://example.com${cardPath("EXA-4")}/plan`;
  const malformed = `https://example.com${cardPath("EXA-5").replace("EXA-5", "%ZZ")}`;
  expect(workBoardKeyFromLink(cardPath("EXA-1"))).toBe("EXA-1");
  expect(workBoardKeyFromLink(`ftp://example.com${cardPath("EXA-1")}`)).toBeUndefined();
  rpc["proposal.detail"].mockReturnValue({
    ...rpc["proposal.detail"](),
    entry: { ...entry, links: [`https://example.com${cardPath("eXa-1")}?from=evidence`, external, `https://example.com${cardPath("EXA-1")}`,
      `https://example.com${cardPath("EXA-2").replace("EXA-2", "%45XA-2")}`, plan, malformed] },
    proposal: { ...proposal, links: [`https://example.com${cardPath("EXA-1")}`, `http://example.com${cardPath("EXA-3")}/#evidence`] },
    links: [{ taskId: "task_example", key: "EXA-4", status: "Done", dueDate: null, deadlineSource: false,
      syncedCheckAt: null, syncedDueDate: null, conflict: false }],
  });
  const openTab = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValueOnce(false);
  const screen = renderSlot(app.navPanels[0], { subPath: `${projectId}/${proposal.id}` }, {
    experimental_rpcContract: rpcContract, rpc, experimental_panel: { openTab },
  });
  const failure = within(await screen.findByRole("region", { name: "Process failure" }));
  const hypothesis = within(screen.getByRole("region", { name: "Fix hypothesis" }));
  const failureKeys = within(failure.getByRole("list", { name: "Work Board tasks" }));
  const hypothesisKeys = within(hypothesis.getByRole("list", { name: "Work Board tasks" }));
  expect(failureKeys.getAllByRole("link").map(link => link.textContent)).toEqual(["EXA-1", "EXA-2"]);
  expect(hypothesisKeys.getAllByRole("link").map(link => link.textContent)).toEqual(["EXA-1", "EXA-3"]);
  for (const href of [external, plan, malformed]) {
    const link = failure.getByRole("link", { name: href });
    expect(link.getAttribute("href")).toBe(href);
    expect(link.getAttribute("target")).toBe("_blank");
  }
  const short = failureKeys.getByRole("link", { name: "EXA-1" });
  expect(short.getAttribute("href")).toBe(cardPath("EXA-1"));
  expect(fireEvent.click(short)).toBe(false);
  expect(fireEvent.click(hypothesis.getByRole("link", { name: "EXA-4" }))).toBe(false);
  const localFallback = vi.fn((event: Event) => {
    expect(event.defaultPrevented).toBe(false);
    event.preventDefault();
  });
  const second = hypothesisKeys.getByRole("link", { name: "EXA-3" });
  expect(second.getAttribute("href")).toBe(cardPath("EXA-3"));
  document.addEventListener("click", localFallback);
  try {
    fireEvent.click(second, { metaKey: true });
    fireEvent.click(second);
  } finally { document.removeEventListener("click", localFallback); }
  expect(localFallback).toHaveBeenCalledTimes(2);
  expect(openTab.mock.calls.map(([call]) => call)).toEqual(["EXA-1", "EXA-4", "EXA-3"].map(taskKey => ({
    tab: workBoardTaskTab, title: taskKey, params: { taskKey, threadId: managerId },
  })));
});

it("resumes the last proposal on the root without reloading its detail or changing the native panel", async () => {
  const panel = app.navPanels[0];
  const Panel = panel.component;
  const subPath = `${projectId}/${proposal.id}`;
  const viewed = renderSlot(panel, { subPath }, { experimental_rpcContract: rpcContract, rpc: fixture() });
  await viewed.findByRole("heading", { name: proposal.title });
  expect(sessionStorage.getItem(lastRouteKey)).toBe(subPath);
  viewed.unmount();

  const rpc = fixture();
  const resumed = renderSlot(panel, { subPath: "" }, {
    experimental_rpcContract: rpcContract, rpc,
    experimental_panelTabs: { open: true, selectedKey: "terminal", tabs: [
      { key: "terminal", title: "Fixture terminal", status: null, closable: true, detail: { kind: "terminal", terminalId: "term_example" } },
    ] },
  });
  const expected = { method: "toPluginPanel", path: "process-journal", options: { subPath, replace: true } };
  await resumed.findByRole("heading", { name: proposal.title });
  await waitFor(() => expect(resumed.inspection.navigateCalls).toEqual([expected]));
  resumed.lifecycle.rerender(<Panel subPath={subPath} />);
  expect(rpc["proposal.detail"]).toHaveBeenCalledExactlyOnceWith({ projectId, proposalId: proposal.id });
  expect(resumed.inspection.experimental_panelCalls).toEqual([]);
  fireEvent.click(resumed.getByRole("link", { name: "Back to board" }));
  expect(resumed.inspection.navigateCalls.at(-1)).toEqual({
    method: "toPluginPanel", path: "process-journal", options: { subPath: projectId },
  });
  resumed.lifecycle.rerender(<Panel subPath={projectId} />);
  expect(await resumed.findByRole("combobox", { name: "Project" })).toBeTruthy();
  expect(sessionStorage.getItem(lastRouteKey)).toBe(projectId);
});

const emptyPanel: ExperimentalPanelTabs = { open: false, selectedKey: null, tabs: [] };
const launcherPanel: ExperimentalPanelTabs = { open: true, selectedKey: "launcher", tabs: [
  { key: "launcher", title: "New tab", status: null, closable: true, detail: { kind: "new-tab" } },
] };

it.each([
  { before: launcherPanel, remembered: null },
  { before: { ...emptyPanel, open: true }, remembered: { projectId, proposalId: kept.id } },
  { before: launcherPanel, remembered: { projectId: "proj_second", proposalId: kept.id } },
])("restores the Journal detail tab after an open launcher or empty panel (%#)", async ({ before, remembered }) => {
  const panel = app.navPanels[0];
  const Panel = panel.component;
  const subPath = `${projectId}/${proposal.id}`;
  const first = renderSlot(panel, { subPath }, {
    experimental_rpcContract: rpcContract, rpc: fixture(), experimental_panelTabs: before,
  });
  await first.findByRole("heading", { name: proposal.title });
  expect(sessionStorage.getItem(panelModeKey)).toBe("launcher");
  first.unmount();
  if (remembered) sessionStorage.setItem(lastProposalKey, JSON.stringify(remembered));

  const openTab = vi.fn(() => true);
  const resumed = renderSlot(panel, { subPath: "" }, {
    experimental_rpcContract: rpcContract, rpc: fixture(),
    experimental_panelTabs: emptyPanel, experimental_panel: { openTab, getTabs: () => emptyPanel },
  });
  await waitFor(() => expect(resumed.inspection.navigateCalls).toEqual([
    { method: "toPluginPanel", path: "process-journal", options: { subPath, replace: true } },
  ]));
  expect(openTab).not.toHaveBeenCalled();
  resumed.lifecycle.rerender(<Panel subPath={subPath} />);
  expect(openTab).toHaveBeenCalledExactlyOnceWith({ tab: journalPanelTab, ...(remembered?.projectId === projectId && { target: remembered }) });
  expect(resumed.getByRole("heading", { name: proposal.title })).toBeTruthy();
});

it.each([
  { remembered: null, initial: launcherPanel, final: launcherPanel, explicit: false },
  { remembered: "hidden", initial: emptyPanel, final: emptyPanel, explicit: false },
  { remembered: "launcher", initial: launcherPanel, final: emptyPanel, explicit: false },
  { remembered: "launcher", initial: emptyPanel, final: { ...launcherPanel, selectedKey: "terminal",
    tabs: [{ key: "terminal", title: "Terminal", status: null, closable: true, detail: { kind: "terminal", terminalId: "term_example" } }],
  } as ExperimentalPanelTabs, explicit: false },
  { remembered: "launcher", initial: emptyPanel, final: emptyPanel, explicit: true },
])("does not open a tab over the initial or new panel choice (%#)", async ({ remembered, initial, final, explicit }) => {
  if (remembered) sessionStorage.setItem(panelModeKey, remembered);
  const panel = app.navPanels[0];
  const Panel = panel.component;
  const subPath = `${projectId}/${proposal.id}`;
  sessionStorage.setItem(lastRouteKey, subPath);
  const openTab = vi.fn(() => true);
  const getTabs = vi.fn(() => initial);
  const screen = renderSlot(panel, { subPath: explicit ? subPath : "" }, {
    experimental_rpcContract: rpcContract, rpc: fixture(),
    experimental_panelTabs: initial, experimental_panel: { openTab, getTabs },
  });
  await screen.findByRole("heading", { name: proposal.title });
  if (!explicit) await waitFor(() => expect(screen.inspection.navigateCalls).toHaveLength(1));
  getTabs.mockReturnValue(final);
  screen.lifecycle.rerender(<Panel subPath={subPath} />);
  expect(openTab).not.toHaveBeenCalled();
});

it("renders the scoped proposal in the Journal tab and empties it when the project changes", async () => {
  const tab = app.tabs.find(tab => tab.id === journalPanelTab.id);
  expect(tab).toMatchObject(journalPanelTab);
  const Panel = tab!.component as ComponentType<PluginNavPanelProps>;
  const next = { ...project, id: "proj_second", name: "Second project" };
  const rpc = { ...fixture(), projects: () => [project, next] };
  const target = { projectId, proposalId: proposal.id };
  sessionStorage.setItem(lastProposalKey, JSON.stringify(target));
  const panel = renderSlot({ component: Panel }, { subPath: projectId }, { experimental_rpcContract: rpcContract, rpc,
    experimental_fixedTabTarget: { panelId: journalPanelTab.context.panelId, tabId: journalPanelTab.id, target } });
  expect(await panel.findByRole("heading", { name: proposal.title })).toBeTruthy();
  expect(panel.queryByRole("region", { name: "Status columns" })).toBeNull();
  expect(rpc.list).not.toHaveBeenCalled();
  expect(rpc["proposal.detail"]).toHaveBeenCalledExactlyOnceWith({ projectId, proposalId: proposal.id });
  panel.lifecycle.rerender(<Panel subPath={next.id} />);
  expect(await panel.findByText("Open a proposal from the board")).toBeTruthy();
  expect(sessionStorage.getItem(lastProposalKey)).toBeNull();
  panel.lifecycle.rerender(<Panel subPath={projectId} />);
  expect(panel.getByText("Open a proposal from the board")).toBeTruthy();
  expect(rpc["proposal.detail"]).toHaveBeenCalledTimes(1);
  panel.lifecycle.rerender(<Panel subPath="proj_unavailable" />);
  expect(panel.getByRole("status").textContent).toContain("This project is unavailable");
});

it("keeps the main board and its paging when opening proposals in a single right tab", async () => {
  window.matchMedia = vi.fn(() => ({ matches: false }) as MediaQueryList);
  const Main = app.navPanels[0].component;
  const Detail = app.tabs.find(tab => tab.id === journalPanelTab.id)!.component as ComponentType<PluginNavPanelProps>;
  const Surface = (props: PluginNavPanelProps) => <><Main {...props} /><Detail {...props} /></>;
  const base = fixture();
  const rpc = { ...base, "proposal.detail": vi.fn((raw: unknown) => ({ ...base["proposal.detail"](),
    proposal: methods["proposal.detail"].input.parse(raw).proposalId === kept.id ? kept : proposal })) };
  const openTab = vi.fn(() => true);
  const screen = renderSlot({ component: Surface }, { subPath: projectId }, { experimental_rpcContract: rpcContract, rpc,
    experimental_panel: { getTabs: () => launcherPanel, openTab } });
  const main = within(screen.getByRole("main"));
  const right = within(screen.getByRole("region", { name: "Journal proposal panel" }));
  expect(await right.findByText("Open a proposal from the board")).toBeTruthy();
  await selectOption(await main.findByRole("combobox", { name: "Manager" }), "Quality manager");
  fireEvent.click(await main.findByRole("button", { name: "Next" }));
  await waitFor(() => expect(rpc.list).toHaveBeenCalledWith(expect.objectContaining({ state: "measuring", offset: 25 })));
  const first = await main.findByRole("link", { name: new RegExp(proposal.title) });
  fireEvent.click(first);
  fireEvent.click(first);
  expect(await right.findByRole("heading", { name: proposal.title })).toBeTruthy();
  expect(openTab).toHaveBeenNthCalledWith(2, { tab: journalPanelTab, target: { projectId, proposalId: proposal.id } });
  expect(main.getByRole("button", { name: "Previous" })).toBeTruthy();
  expect(main.getByRole("combobox", { name: "Manager" }).textContent).toContain("Quality manager");
  fireEvent.click(main.getByRole("button", { name: "History" }));
  fireEvent.click(await main.findByRole("link", { name: new RegExp(kept.title) }));
  expect(await right.findByRole("heading", { name: kept.title })).toBeTruthy();
  expect(openTab).toHaveBeenLastCalledWith({ tab: journalPanelTab, target: { projectId, proposalId: kept.id } });
  expect(main.getByRole("button", { name: "History" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.inspection.navigateCalls).toEqual([]);
  fireEvent.click(right.getByRole("button", { name: "Clear proposal" }));
  expect(right.getByText("Open a proposal from the board")).toBeTruthy();
  expect(sessionStorage.getItem(lastProposalKey)).toBeNull();
});

it.each([
  { width: 767, open: true, accepts: true, attempts: 0 },
  { width: 768, open: false, accepts: true, attempts: 0 },
  { width: 768, open: true, accepts: false, attempts: 1 },
])("keeps main navigation for a compact, closed, or declined panel (%#)", async ({ width, open, accepts, attempts }) => {
  window.matchMedia = vi.fn(query => ({ matches: query === "(max-width: 767px)" && width <= 767 }) as MediaQueryList);
  const openTab = vi.fn(() => accepts);
  const screen = renderSlot(app.navPanels[0], { subPath: projectId }, { experimental_rpcContract: rpcContract, rpc: fixture(),
    experimental_panel: { getTabs: () => ({ ...emptyPanel, open }), openTab } });
  const link = await screen.findByRole("link", { name: new RegExp(proposal.title) });
  expect(link.getAttribute("href")).toBe(proposalPath(projectId, proposal.id));
  for (const modifiers of [{ metaKey: true }, { button: 1 }]) {
    const defaultState: boolean[] = [];
    document.addEventListener("click", event => { defaultState.push(event.defaultPrevented); event.preventDefault(); }, { once: true });
    fireEvent.click(link, modifiers);
    expect(defaultState).toEqual([false]);
  }
  expect(screen.inspection.navigateCalls).toEqual([]);
  expect(openTab).not.toHaveBeenCalled();
  fireEvent.click(link);
  expect(openTab).toHaveBeenCalledTimes(attempts);
  expect(screen.inspection.navigateCalls).toEqual([{ method: "toPluginPanel", path: "process-journal", options: { subPath: `${projectId}/${proposal.id}` } }]);
  expect(sessionStorage.getItem(lastProposalKey)).toBeNull();
});
it.each([
  { state: "kept", board: projectId },
  { state: "withdrawn", board: projectId },
  { state: "missing", board: projectId },
  { state: "withdrawn", board: `${projectId}/board/hidden` },
] as const)("returns to $board when the remembered proposal is $state", async ({ state, board }) => {
  const rpc = fixture();
  const detail = rpc["proposal.detail"]();
  rpc["proposal.detail"].mockClear().mockImplementation(() => {
    if (state === "missing") throw new Error(proposalMissingMessage);
    return { ...detail, proposal: { ...proposal, state } };
  });
  sessionStorage.setItem(lastRouteKey, `${board}/${proposal.id}`);
  const screen = renderSlot(app.navPanels[0], { subPath: "" }, { experimental_rpcContract: rpcContract, rpc });
  await waitFor(() => expect(screen.inspection.navigateCalls.at(-1)).toEqual({
    method: "toPluginPanel", path: "process-journal", options: { subPath: board, replace: true },
  }));
  expect(sessionStorage.getItem(lastRouteKey)).toBe(board);
  expect(screen.queryByRole("heading", { name: proposal.title })).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("preserves the remembered route on a transient error and allows retry", async () => {
  const rpc = fixture();
  rpc["proposal.detail"].mockImplementationOnce(() => { throw new Error("Temporarily unavailable"); });
  const subPath = `${projectId}/${proposal.id}`;
  sessionStorage.setItem(lastRouteKey, subPath);
  const screen = renderSlot(app.navPanels[0], { subPath: "" }, { experimental_rpcContract: rpcContract, rpc });
  expect((await screen.findByRole("alert")).textContent).toContain("Temporarily unavailable");
  expect(screen.inspection.navigateCalls).toEqual([]);
  expect(sessionStorage.getItem(lastRouteKey)).toBe(subPath);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screen.inspection.navigateCalls.at(-1)).toEqual({
    method: "toPluginPanel", path: "process-journal", options: { subPath, replace: true },
  }));
});

it("ignores a late restore when an explicit link to a closed proposal arrives", async () => {
  const rpc = fixture();
  const detail = rpc["proposal.detail"]();
  let resolve!: (value: typeof detail) => void;
  const pending = new Promise<typeof detail>(done => { resolve = done; });
  const getDetail = vi.fn((request: unknown) => methods["proposal.detail"].input.parse(request).proposalId === proposal.id
    ? pending : { ...detail, proposal: kept });
  sessionStorage.setItem(lastRouteKey, `${projectId}/${proposal.id}`);
  const panel = app.navPanels[0];
  const Panel = panel.component;
  const screen = renderSlot(panel, { subPath: "" }, {
    experimental_rpcContract: rpcContract, rpc: { ...rpc, "proposal.detail": getDetail },
  });
  await waitFor(() => expect(getDetail).toHaveBeenCalledTimes(1));
  const explicit = `${projectId}/${kept.id}`;
  screen.lifecycle.rerender(<Panel subPath={explicit} />);
  await screen.findByRole("heading", { name: kept.title });
  await act(async () => resolve(detail));
  expect(screen.inspection.navigateCalls).toEqual([]);
  expect(sessionStorage.getItem(lastRouteKey)).toBe(explicit);
});

it.each(["proj_unavailable/proposal_example", "proj_example/%ZZ"])("clears invalid saved locations (%s)", async saved => {
  const rpc = fixture();
  sessionStorage.setItem(lastRouteKey, saved);
  const screen = renderSlot(app.navPanels[0], { subPath: "" }, { experimental_rpcContract: rpcContract, rpc });
  await screen.findByRole("region", { name: "Status columns" });
  expect(sessionStorage.getItem(lastRouteKey)).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(rpc["proposal.detail"]).not.toHaveBeenCalled();
});

it("still opens the board when session storage is unavailable", async () => {
  const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("Storage disabled"); });
  try {
    const screen = renderSlot(app.navPanels[0], { subPath: "" }, { experimental_rpcContract: rpcContract, rpc: fixture() });
    expect(await screen.findByRole("region", { name: "Status columns" })).toBeTruthy();
    expect(screen.inspection.navigateCalls).toEqual([]);
  } finally { read.mockRestore(); }
});

it.each([
  { incidentOnly: false, result: null, badge: "Result · Review required" },
  { incidentOnly: false, result: "superseded", badge: "Result · Needs a new review" },
  { incidentOnly: true, result: null, badge: null },
  { incidentOnly: true, result: "superseded", badge: null },
  { incidentOnly: true, result: "pending", badge: "Result · Awaiting reviewer" },
] as const)("shows the board review status for incidentOnly=$incidentOnly and result $result", async ({ incidentOnly, result, badge }) => {
  const rpc = { ...fixture(), projects: () => [{ ...project, incidentOnly }],
    list: (raw: unknown) => {
      const data = page(raw);
      return { ...data, items: data.items.map(item => ({ ...item,
        review: { ...review, result: result && { version: 1, status: result } } })) };
    } };
  const screen = renderSlot(app.navPanels[0], { subPath: projectId }, { experimental_rpcContract: rpcContract, rpc });
  const card = await screen.findByRole("link", { name: /Require approval.*Missed approval/ });
  if (badge) expect(within(card).getByText(badge)).toBeTruthy();
  else expect(within(card).queryByText(/^(Hypothesis|Result) ·/)).toBeNull();
});

it.each([false, true])("states the legacy review requirement only outside incident-only mode (incidentOnly=%s)", async incidentOnly => {
  const rpc = fixture();
  const screen = renderSlot(app.navPanels[0], { subPath: `${projectId}/${proposal.id}` }, {
    experimental_rpcContract: rpcContract, rpc: { ...rpc, projects: () => [{ ...project, incidentOnly }],
      "proposal.detail": () => ({ ...rpc["proposal.detail"](), review: { ...review, legacy: true } }) },
  });
  const panel = within(await screen.findByRole("region", { name: "Independent review" }));
  expect(panel.queryByText(/A result review is required/) === null).toBe(incidentOnly);
});

it.each([
  { incidentOnly: false, label: "Needs a new review" },
  { incidentOnly: true, label: "Superseded" },
])("labels a superseded review on the proposal page for incidentOnly=$incidentOnly", async ({ incidentOnly, label }) => {
  const rpc = fixture();
  const round: ReviewRound = {
    projectId, proposalId: proposal.id, version: 1, generation: 1, reviewerId: "thr_reviewer", submittedBy: managerId, submittedAt: now,
    hash: "example-hash", status: "superseded", verdict: null, feedback: null, decidedAt: null, delivery: "sent",
    snapshot: { stage: "result", hypothesisVersion: 1, hypothesisHash: "example-hash", conclusion: "Improved", observations: [{ seq: 1, at: now, observation: { note: "Checked" } }],
      experiment: { title: proposal.title, links: [],
        entry: { id: entry.id, title: entry.title, failure: entry.failure, gap: entry.gap, links: entry.links },
        hypothesis: proposal.hypothesis, metric: proposal.metric, rollbackCondition: proposal.rollbackCondition } },
  };
  const screen = renderSlot(app.navPanels[0], { subPath: `${projectId}/${proposal.id}` }, {
    experimental_rpcContract: rpcContract, rpc: { ...rpc, projects: () => [{ ...project, incidentOnly }],
      "proposal.detail": () => ({ ...rpc["proposal.detail"](),
        review: { ...review, result: { version: 1, status: "superseded" } }, reviewRounds: [round] }) },
  });
  const panel = within(await screen.findByRole("region", { name: "Independent review" }));
  expect(panel.getByText(label)).toBeTruthy();
  expect(panel.getByText(`Result v1 · ${label}`)).toBeTruthy();
});

it("shows five stable columns and pages only the selected status", async () => {
  const rpc = fixture();
  const screen = renderSlot(app.navPanels[0], { subPath: projectId }, { experimental_rpcContract: rpcContract, rpc });
  const columns = within(await screen.findByRole("region", { name: "Status columns" }));
  expect(columns.getAllByRole("heading").map(heading => heading.textContent))
    .toEqual(["Proposed", "Applied", "Measuring", "Kept", "Reverted"]);
  const measuring = within(columns.getByRole("region", { name: "Measuring" }));
  const card = await measuring.findByRole("link", { name: /Require approval.*Missed approval.*Overdue/ });
  expect(card.getAttribute("href")).toBe(proposalPath(projectId, proposal.id));
  expect(within(card).getByText("Result · Approved")).toBeTruthy();
  expect(within(columns.getByRole("region", { name: "Kept" })).getByText("Last 3 months")).toBeTruthy();
  expect(await within(columns.getByRole("region", { name: "Kept" })).findByRole("link", { name: /Keep the release checklist/ })).toBeTruthy();
  expect(rpc.list).toHaveBeenCalledWith(expect.objectContaining({ view: "history", range: "quarter", state: "kept" }));
  const empty = await within(columns.getByRole("region", { name: "Applied" })).findByText("No proposals.");
  expect(empty.parentElement?.classList.contains("bg-muted/35")).toBe(false);
  expect(screen.queryByRole("region", { name: "Proposal detail" })).toBeNull();
  expect(rpc["proposal.detail"]).not.toHaveBeenCalled();
  rpc.list.mockClear();
  fireEvent.click(measuring.getByRole("button", { name: "Next" }));
  await waitFor(() => expect(rpc.list).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    state: "measuring", view: "board", offset: 25,
  })));
  const pagedCard = await measuring.findByRole("link", { name: /Require approval/ });
  fireEvent.click(pagedCard);
  expect(screen.inspection.navigateCalls).toContainEqual({
    method: "toPluginPanel", path: "process-journal", options: { subPath: `${projectId}/${proposal.id}` },
  });
  const Journal = app.navPanels[0].component;
  const viewport = screen.getByRole("main");
  viewport.scrollTop = 320;
  screen.rerender(<Journal subPath={`${projectId}/${proposal.id}`} />);
  expect(viewport.scrollTop).toBe(0);
  expect(await screen.findByRole("heading", { name: "Timeline" })).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Status columns" })).toBeNull();
  const back = screen.getByRole("link", { name: "Back to board" });
  expect(back.textContent).not.toContain("Back to board");
  expect(back.getAttribute("href")).toBe(`/plugins/process-journal/process-journal/${projectId}`);
  expect(back.closest("header")?.classList.contains("sticky")).toBe(true);
  fireEvent.click(back);
  expect(screen.inspection.navigateCalls.at(-1)).toEqual({
    method: "toPluginPanel", path: "process-journal", options: { subPath: projectId },
  });
  rpc.list.mockClear();
  viewport.scrollTop = 480;
  screen.rerender(<Journal subPath={projectId} />);
  expect(viewport.scrollTop).toBe(0);
  await waitFor(() => expect(rpc.list).toHaveBeenCalledWith(expect.objectContaining({ state: "measuring", offset: 25 })));
  rpc.list.mockClear();
  fireEvent.click(screen.getByRole("checkbox", { name: "Overdue only" }));
  expect(within(screen.getByRole("region", { name: "Kept" })).queryByRole("link")).toBeNull();
  await waitFor(() => expect(rpc.list).toHaveBeenCalledWith(expect.objectContaining({ state: "measuring", overdue: true, offset: 0 })));
  expect(rpc.list).not.toHaveBeenCalledWith(expect.objectContaining({ state: "kept" }));
});

it("retains history filters on the way back from a proposal", async () => {
  const rpc = fixture();
  const screen = renderSlot(app.navPanels[0], { subPath: "" }, { experimental_rpcContract: rpcContract, rpc });
  await screen.findByRole("button", { name: "History" });
  fireEvent.click(screen.getByRole("button", { name: "History" }));
  await selectOption(screen.getByRole("combobox", { name: "Manager" }), "Release manager");
  await waitFor(() => expect(rpc.list).toHaveBeenCalledWith(expect.objectContaining({
    projectId, managerId, view: "history", range: "quarter",
  })));
  await selectOption(screen.getByRole("combobox", { name: "Range" }), "Last month");
  fireEvent.click(await screen.findByRole("link", { name: /Require approval/ }));
  expect(screen.inspection.navigateCalls).toContainEqual({
    method: "toPluginPanel", path: "process-journal", options: { subPath: `${projectId}/${proposal.id}` },
  });
  const Journal = app.navPanels[0].component;
  screen.rerender(<Journal subPath={`${projectId}/${proposal.id}`} />);
  expect(await screen.findByRole("link", { name: "Back to history" })).toBeTruthy();
  rpc.list.mockClear();
  screen.rerender(<Journal subPath={projectId} />);
  await waitFor(() => expect(rpc.list).toHaveBeenCalledWith(expect.objectContaining({
    projectId, managerId, view: "history", range: "month",
  })));
});

it("reports an unavailable project without querying another project's proposal", async () => {
  const rpc = fixture();
  sessionStorage.setItem(lastRouteKey, `${projectId}/${proposal.id}`);
  const screen = renderSlot(app.navPanels[0], { subPath: `proj_missing/${proposal.id}` }, { experimental_rpcContract: rpcContract, rpc });
  expect((await screen.findByRole("alert")).textContent).toContain("This project is unavailable");
  fireEvent.click(screen.getByRole("link", { name: "Back to Process Journal" }));
  expect(screen.inspection.navigateCalls).toEqual([
    { method: "toPluginPanel", path: "process-journal", options: { subPath: projectId } },
  ]);
  expect(rpc.list).not.toHaveBeenCalled();
  expect(rpc["proposal.detail"]).not.toHaveBeenCalled();
});

it("explains automatic review runs and shows their outcomes separately from the proposal digest", async () => {
  const rpc = {
    ...fixture(),
    "run.list": vi.fn().mockReturnValueOnce({ items: [], nextOffset: null }).mockReturnValue({
      items: [{
        id: "run_example", projectId, managerId, skill: "process-journal", occurrence: "2026-11-27",
        createdAt: now, status: "completed", finishedAt: now + 1000, delayed: false,
        note: "Reviewed two open proposals.",
      }],
      nextOffset: null,
    }),
  };
  const screen = renderSlot(app.navPanels[0], { subPath: projectId }, { experimental_rpcContract: rpcContract, rpc });
  fireEvent.click(await screen.findByRole("button", { name: "Review runs" }));
  const runs = within(screen.getByRole("region", { name: "Review runs" }));
  expect(runs.getByText(/automatic proposal reviews/)).toBeTruthy();
  expect(await runs.findByText("No review runs to show.")).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Weekly digest" })).toBeNull();
  await selectOption(screen.getByRole("combobox", { name: "Manager" }), "Release manager");
  expect(await runs.findByText("Completed")).toBeTruthy();
  expect(runs.getByText("Reviewed two open proposals.")).toBeTruthy();
  expect(runs.getByText("run_example")).toBeTruthy();
  expect(rpc["run.list"]).toHaveBeenLastCalledWith(expect.objectContaining({ projectId, managerId }));
});

it("opens and pages a hidden Measuring column and returns to its list from detail", async () => {
  const columns = defaultColumns.map(column => column.id === "measuring"
    ? { ...column, name: "Collecting evidence", visible: false, icon: "Clock" as const, color: "steelblue" as const } : column);
  const rpc = fixture();
  rpc["config.get"].mockReturnValue({ revision: 1, columns });
  const openTab = vi.fn(() => true);
  const screen = renderSlot(app.navPanels[0], { subPath: projectId }, { experimental_rpcContract: rpcContract, rpc,
    experimental_panel: { getTabs: () => launcherPanel, openTab } });
  const hidden = await screen.findByRole("link", { name: "Hidden columns" });
  expect(screen.queryByRole("region", { name: "Collecting evidence" })).toBeNull();
  expect(hidden.getAttribute("href")).toBe(hiddenColumnsPath(projectId));
  const Journal = app.navPanels[0].component;
  screen.rerender(<Journal subPath={`${projectId}/board/hidden`} />);
  const measuring = within(await screen.findByRole("region", { name: "Collecting evidence" }));
  expect(await measuring.findByText("26 proposals")).toBeTruthy();
  expect(rpc.list).toHaveBeenCalledWith(expect.objectContaining({ state: "measuring", view: "board", withTotal: true }));
  fireEvent.click(measuring.getByRole("button", { name: "Next" }));
  await waitFor(() => expect(rpc.list).toHaveBeenCalledWith(expect.objectContaining({ withTotal: true, offset: 25 })));
  const card = await measuring.findByRole("link", { name: /Require approval/ });
  expect(card.getAttribute("href")).toBe(hiddenColumnsPath(projectId, proposal.id));
  fireEvent.click(card);
  expect(openTab).toHaveBeenCalledExactlyOnceWith({ tab: journalPanelTab, target: { projectId, proposalId: proposal.id } });
  expect(screen.inspection.navigateCalls).toEqual([]);
  screen.rerender(<Journal subPath={`${projectId}/board/hidden/${proposal.id}`} />);
  expect((await screen.findByRole("link", { name: "Back to hidden columns" })).getAttribute("href")).toBe(hiddenColumnsPath(projectId));
  expect(await screen.findByText("Collecting evidence")).toBeTruthy();
  screen.rerender(<Journal subPath={`${projectId}/board/hidden`} />);
  await waitFor(() => expect(rpc.list).toHaveBeenLastCalledWith(expect.objectContaining({ state: "measuring", offset: 25 })));
});

it("updates column order on the project event and falls back to defaults after a display read fails", async () => {
  const rpc = fixture();
  const screen = renderSlot(app.navPanels[0], { subPath: projectId }, { experimental_rpcContract: rpcContract, rpc });
  const board = within(await screen.findByRole("region", { name: "Status columns" }));
  expect(board.getAllByRole("heading")[0]?.textContent).toBe("Proposed");
  const first = { ...defaultColumns[4]!, name: "Rolled back", icon: "X" as const, color: "indianred" as const };
  rpc["config.get"].mockReturnValue({ revision: 1, columns: [first, ...defaultColumns.slice(0, -1)] });
  await screen.behavior.emitRealtime("journal:changed", { projectId });
  expect(await board.findByRole("heading", { name: "Rolled back" })).toBeTruthy();
  expect(board.getAllByRole("heading")[0]?.textContent).toBe("Rolled back");
  const mark = within(board.getByRole("region", { name: "Rolled back" })).getByRole("heading").previousElementSibling;
  expect(mark?.querySelector('[data-icon="X"]')).toBeTruthy();
  expect((mark as HTMLElement).style.color).toBe("indianred");
  rpc["config.get"].mockImplementationOnce(() => { throw new Error("Display unavailable"); });
  await screen.behavior.emitRealtime("journal:changed", { projectId });
  expect(await board.findByRole("heading", { name: "Reverted" })).toBeTruthy();
  expect(board.getAllByRole("heading")[0]?.textContent).toBe("Proposed");
});

it("keeps hidden closed statuses filterable in History even when all board columns are hidden", async () => {
  const rpc = fixture();
  rpc["config.get"].mockReturnValue({ revision: 1, columns: defaultColumns.map(column => ({
    ...column, visible: false, name: column.id === "kept" ? "Retained" : column.name,
  })) });
  const screen = renderSlot(app.navPanels[0], { subPath: projectId }, { experimental_rpcContract: rpcContract, rpc });
  expect(await screen.findByText("All board columns are hidden.")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Open Process Journal settings" }).getAttribute("href"))
    .toBe("/settings/plugins/process-journal");
  expect(screen.getByRole("link", { name: "Hidden columns" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "History" }));
  const options = await openSelect(screen.getByRole("combobox", { name: "Status" }));
  expect(options.getByRole("option", { name: "Withdrawn" })).toBeTruthy();
  fireEvent.click(options.getByRole("option", { name: "Retained" }));
  await waitFor(() => expect(rpc.list).toHaveBeenLastCalledWith(expect.objectContaining({ view: "history", state: "kept" })));
});

it("autosaves ordered status edits and keeps a conflicting draft until reload", async () => {
  const rpc = fixture();
  let finishFirst!: (result: unknown) => void;
  const configSet = vi.fn().mockReturnValueOnce(new Promise(resolve => { finishFirst = resolve; })).mockReturnValueOnce({
    ok: false, code: "board_display_conflict", current: { revision: 2, columns: defaultColumns },
  }).mockReturnValueOnce({ ok: true, revision: 3, columns: null });
  const screen = renderSlot(app.settingsSections[0], {}, {
    experimental_rpcContract: rpcContract, rpc: { ...rpc, "config.set": configSet,
      "config.get": request => methods["config.get"].input.parse(request).key === "boardDisplay" ? rpc["config.get"]() : configSchema.parse({}) },
  });
  const name = await screen.findByRole("textbox", { name: "Measuring name" }) as HTMLInputElement;
  const statuses = within(screen.getByRole("region", { name: "Statuses" }));
  expect(statuses.queryByRole("button", { name: "Save" })).toBeNull();
  fireEvent.change(name, { target: { value: " " } });
  fireEvent.blur(name);
  expect((await statuses.findByRole("alert")).textContent).toContain("1–64 characters");
  expect(configSet).not.toHaveBeenCalled();
  fireEvent.change(name, { target: { value: "Collecting evidence" } });
  expect(configSet).not.toHaveBeenCalled();
  name.focus();
  fireEvent.keyDown(name, { key: "Enter" });
  const named = defaultColumns.map(column => column.id === "measuring" ? { ...column, name: "Collecting evidence" } : column);
  await waitFor(() => expect(configSet).toHaveBeenCalledExactlyOnceWith({
    projectId, key: "boardDisplay", value: { expectedRevision: 0, columns: named },
  }));
  const icon = statuses.getByRole("combobox", { name: "Measuring icon" });
  await selectOption(icon, "Clock");
  expect(icon.querySelector('[data-icon="Clock"]')).toBeTruthy();

  const color = statuses.getByRole("button", { name: "Measuring color" });
  fireEvent.click(color);
  const palette = within(await documentScreen.findByRole("dialog", { name: "Measuring color" }));
  expect(palette.getByRole("button", { name: "Default", pressed: true })).toBeTruthy();
  fireEvent.click(palette.getByRole("button", { name: "Blue" }));
  expect((color.querySelector("span") as HTMLElement).style.color).toBe("steelblue");
  fireEvent.click(screen.getByRole("checkbox", { name: "Show Measuring on board" }));
  const rows = within(screen.getByRole("region", { name: "Statuses" })).getByRole("list");
  rows.getBoundingClientRect = () => new DOMRect(0, 0, 640, 220);
  within(rows).getAllByRole("listitem").forEach((row, index) => {
    row.getBoundingClientRect = () => new DOMRect(0, index * 44, 640, 44);
  });
  const grip = screen.getByRole("button", { name: "Reorder Measuring" });
  grip.focus();
  fireEvent.keyDown(grip, { key: " ", code: "Space" });
  await act(() => new Promise(resolve => setTimeout(resolve, 0)));
  fireEvent.keyDown(grip, { key: "ArrowUp", code: "ArrowUp" });
  fireEvent.keyDown(grip, { key: " ", code: "Space" });
  expect(configSet).toHaveBeenCalledTimes(1);
  await act(async () => { finishFirst({ ok: true, revision: 1, columns: named }); });
  expect((await statuses.findByRole("alert")).textContent).toMatch(/another window/i);
  expect(name.value).toBe("Collecting evidence");
  expect(configSet).toHaveBeenLastCalledWith({ projectId, key: "boardDisplay", value: { expectedRevision: 1, columns: [
    defaultColumns[0], { ...defaultColumns[2], name: "Collecting evidence", visible: false, icon: "Clock", color: "steelblue" },
    defaultColumns[1], ...defaultColumns.slice(3),
  ] } });
  rpc["config.get"].mockReturnValue({ revision: 2, columns: defaultColumns });
  fireEvent.click(statuses.getByRole("button", { name: "Reload" }));
  await waitFor(() => expect(name.value).toBe("Measuring"));
  fireEvent.click(statuses.getByRole("button", { name: "Restore defaults" }));
  await waitFor(() => expect(configSet).toHaveBeenLastCalledWith({
    projectId, key: "boardDisplay", value: { expectedRevision: 2, columns: null },
  }));
});

it("shows the pinned review evidence and disables Keep while the verdict is pending", async () => {
  const rpc = fixture();
  const round: ReviewRound = {
    projectId, proposalId: proposal.id, version: 1, generation: 1, reviewerId: "thr_reviewer",
    submittedBy: managerId, submittedAt: now, hash: "example", status: "pending",
    feedback: null, verdict: null, decidedAt: null, delivery: "sent",
    snapshot: { stage: "result", hypothesisVersion: 1, hypothesisHash: "example-hash", experiment: { title: proposal.title, links: [],
      entry: { id: entry.id, title: entry.title, failure: entry.failure, gap: entry.gap, links: entry.links },
      hypothesis: proposal.hypothesis, metric: proposal.metric, rollbackCondition: proposal.rollbackCondition },
    conclusion: "The observed checklist improved", observations: [{ seq: 1, at: now,
      observation: { note: "The checklist was followed", evidence: ["https://example.com/report"] } }] },
  };
  const screen = renderSlot(app.navPanels[0], { subPath: `${projectId}/${proposal.id}` }, {
    experimental_rpcContract: rpcContract, rpc: { ...rpc, "proposal.detail": () => ({
      ...rpc["proposal.detail"](), review: { ...review, result: { version: 1, status: "pending" } }, reviewRounds: [round],
    }) },
  });
  const panel = within(await screen.findByRole("region", { name: "Independent review" }));
  expect(panel.getByText("@thread:thr_reviewer")).toBeTruthy();
  const trigger = panel.getByText("Result v1 · Awaiting reviewer").closest("summary")!;
  expect(trigger.parentElement?.hasAttribute("open")).toBe(false);
  fireEvent.click(trigger);
  expect(trigger.parentElement?.hasAttribute("open")).toBe(true);
  expect(panel.getByText(/@thread:thr_example submitted .* · Reviewer @thread:thr_reviewer/)).toBeTruthy();
  expect(panel.getByText("The observed checklist improved")).toBeTruthy();
  expect(panel.getByText("The checklist was followed")).toBeTruthy();
  expect(panel.getByText("https://example.com/report").getAttribute("href")).toBe("https://example.com/report");
  const button = within(screen.getByRole("region", { name: "Decision" })).getByRole("button", { name: "Keep" }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
});

it.each(["proposed", "applied", "kept"] as const)("offers only the eligible date controls for %s", async state => {
  const rpc = fixture();
  const draft = { ...proposal, state, checkAt: null };
  rpc["proposal.detail"].mockImplementation(() => ({
    ...row, proposal: draft, nextBefore: null, links: [], managerReachable: true, measured: false, measurementSpec: "current", review, events: [],
  }));
  const screen = renderSlot(app.navPanels[0], { subPath: `${projectId}/${proposal.id}` }, { experimental_rpcContract: rpcContract, rpc });
  await screen.findByRole("heading", { name: proposal.title });
  if (state === "kept") {
    expect(screen.queryByRole("button", { name: "Edit deadline" })).toBeNull();
  } else {
    const trigger = screen.getByRole("button", { name: "Edit deadline" });
    expect(trigger.querySelector('[data-icon="Edit"]')).toBeTruthy();
    fireEvent.click(trigger);
    const editor = within(await documentScreen.findByRole("dialog", { name: "Deadline calendar" }));
    expect(editor.getByLabelText("Deadline time")).toBeTruthy();
    expect(editor.queryByRole("button", { name: "Measurement check" })).toBeNull();
    expect(editor.queryByRole("button", { name: "Save dates" })).toBeNull();
  }
});

it.each([
  { label: "Deadline", other: "Measurement check", day: "November 1, 2026", time: "01:30",
    patch: { deadlineAt: Date.parse("2026-11-01T05:30:00Z") }, gap: false },
  { label: "Measurement check", other: "Deadline", day: "March 8, 2026", time: "02:30",
    patch: { checkAt: Date.parse("2026-03-08T07:00:00Z") }, gap: true },
])("saves only the $label field as a revision-checked epoch value", async ({ label, other, day, time, patch, gap }) => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-03-01T00:00:00Z"));
  try {
    const rpc = fixture();
    const local = { ...project, timeZone: "America/New_York" };
    const initial = { ...proposal, checkAt: Date.parse("2026-03-07T20:00:00.123Z"), deadlineAt: Date.parse("2026-11-02T15:00:00Z") };
    const linkedCard = { taskId: "task_example", key: "EXA-1", status: "Done", dueDate: "2026-03-07",
      deadlineSource: true, syncedCheckAt: initial.checkAt, syncedDueDate: "2026-03-07", conflict: false };
    const screen = renderSlot(app.navPanels[0], { subPath: `${projectId}/${proposal.id}` }, { experimental_rpcContract: rpcContract, rpc: {
      ...rpc, projects: () => [local], "proposal.detail": () => ({ ...rpc["proposal.detail"](), proposal: initial, links: [linkedCard] }),
    } });
    const trigger = await screen.findByRole("button", { name: `Edit ${label.toLowerCase()}` });
    const dateRow = trigger.closest("dd")!;
    vi.spyOn(dateRow, "getBoundingClientRect").mockReturnValue(
      { x: 300, y: 200, top: 200, left: 300, right: 480, bottom: 232, width: 180, height: 32, toJSON: () => ({}) },
    );
    fireEvent.click(trigger);
    const dialog = await documentScreen.findByRole("dialog", { name: `${label} calendar` });
    await waitFor(() => expect(dialog.parentElement?.style.getPropertyValue("--radix-popper-anchor-width")).toBe("180px"));
    const editor = within(dialog);
    expect(editor.getByText(/America\/New_York/)).toBeTruthy();
    expect(editor.queryByRole("group", { name: "Date to edit" })).toBeNull();
    expect(editor.queryByLabelText(`${other} time`)).toBeNull();
    fireEvent.click(editor.getByRole("button", { name: day }));
    fireEvent.change(editor.getByLabelText(`${label} time`), { target: { value: time } });
    if (gap) {
      expect(editor.getByText("Resolves to 2026-03-08 03:00.")).toBeTruthy();
      expect(editor.getByText(/next reconciliation/)).toBeTruthy();
    }
    expect(rpc["proposal.update"]).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    await waitFor(() => expect(rpc["proposal.update"]).toHaveBeenCalledExactlyOnceWith({
      projectId, proposalId: proposal.id, revision: proposal.revision, patch,
    }));
  } finally { clock.mockRestore(); }
});

it("keeps invalid drafts, rejects stale revisions and preserves an untouched check", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-03-01T00:00:00Z"));
  try {
    const rpc = fixture();
    let current = { ...proposal, checkAt: Date.parse("2026-04-01T10:30:42.123Z"), deadlineAt: Date.parse("2026-04-05T13:30:55.123Z") };
    const screen = renderSlot(app.navPanels[0], { subPath: `${projectId}/${proposal.id}` }, { experimental_rpcContract: rpcContract, rpc: {
      ...rpc, "proposal.detail": () => ({ ...rpc["proposal.detail"](), proposal: current }),
    } });
    const trigger = await screen.findByRole("button", { name: "Edit deadline" });
    fireEvent.click(trigger);
    const getEditor = async () => within(await documentScreen.findByRole("dialog", { name: "Deadline calendar" }));
    let editor = await getEditor();
    fireEvent.click(editor.getByRole("button", { name: "April 1, 2026" }));
    fireEvent.change(editor.getByLabelText("Deadline time"), { target: { value: "10:00" } });
    fireEvent.click(trigger);
    expect((await screen.findByRole("alert")).textContent).toContain("must be before");
    expect(rpc["proposal.update"]).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    editor = await getEditor();
    expect(editor.getByRole("button", { name: "April 1, 2026", pressed: true })).toBeTruthy();
    fireEvent.click(editor.getByRole("button", { name: "April 6, 2026" }));
    current = { ...current, revision: current.revision + 1, deadlineAt: Date.parse("2026-04-07T13:30:55.123Z") };
    await screen.behavior.emitRealtime("journal:changed", { projectId });
    fireEvent.click(trigger);
    expect((await screen.findByRole("alert")).textContent).toContain("Proposal dates changed");
    expect(rpc["proposal.update"]).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    editor = await getEditor();
    expect(editor.getByRole("button", { name: "April 7, 2026", pressed: true })).toBeTruthy();
    fireEvent.click(editor.getByRole("button", { name: "April 8, 2026" }));
    fireEvent.change(editor.getByLabelText("Deadline time"), { target: { value: "10:00" } });
    fireEvent.click(trigger);
    await waitFor(() => expect(rpc["proposal.update"]).toHaveBeenCalledExactlyOnceWith({
      projectId, proposalId: proposal.id, revision: current.revision, patch: { deadlineAt: Date.parse("2026-04-08T10:00:00Z") },
    }));
  } finally { clock.mockRestore(); }
});

it("uses existing config writes for schedule time, skill, and the enabled flag", async () => {
  const configSet = vi.fn((request: unknown) => methods["config.set"].input.parse(request).value);
  const commands = vi.fn(async () => ({ commands: [
    { name: "example-compound", source: "skill" as const, origin: "project" as const, description: "Review improvements", argumentHint: null },
    { name: "weekly-review", source: "skill" as const, origin: "project" as const, description: null, argumentHint: null },
    { name: "example-command", source: "command" as const, origin: "project" as const, description: null, argumentHint: null },
  ] }));
  const screen = renderSlot(app.settingsSections[0], {}, { experimental_rpcContract: rpcContract, rpc: {
    projects: () => [project],
    "config.get": request => methods["config.get"].input.parse(request).key === "boardDisplay" ? { revision: 0, columns: null } : configSchema.parse({
      enabled: true, defaultManager: managerId, managers: [managerId], scheduleTime: "02:00",
    }),
    "config.set": configSet,
  }, sdk: {
    threads: { get: async () => makeThreadResponse({ id: managerId, projectId, title: "Release manager", environmentId: "env_example", providerId: "codex" }) },
    projects: { commands },
  } });
  const section = within(await screen.findByRole("region", { name: "Self-compound" }));
  const scheduleSwitch = await section.findByRole("switch", { name: "Enable Self-compound", checked: false }) as HTMLButtonElement;
  expect(scheduleSwitch.disabled).toBe(true);
  expect(section.getByText("Release manager")).toBeTruthy();
  expect(section.getByRole("link", { name: "Review runs" }).getAttribute("href")).toBe(reviewRunsPath(projectId));
  const time = section.getByLabelText("Daily local time");
  fireEvent.change(time, { target: { value: "03:30" } });
  fireEvent.blur(time);
  await waitFor(() => expect(configSet).toHaveBeenCalledWith({ projectId, key: "scheduleTime", value: "03:30" }));
  const skill = section.getByRole("combobox", { name: "Project skill" }) as HTMLInputElement;
  await waitFor(() => expect(skill.disabled).toBe(false));
  expect(skill.getAttribute("aria-expanded")).toBe("false");
  fireEvent.focus(skill);
  expect(skill.getAttribute("aria-expanded")).toBe("true");
  fireEvent.change(skill, { target: { value: "unlisted" } });
  fireEvent.blur(skill);
  expect((await section.findByRole("alert")).textContent).toBe("Choose an available skill.");
  expect(configSet).toHaveBeenCalledTimes(1);
  fireEvent.change(skill, { target: { value: "example" } });
  expect(section.queryByRole("option", { name: /example-command/ })).toBeNull();
  fireEvent.click(await section.findByRole("option", { name: /example-compound/ }));
  await waitFor(() => expect(scheduleSwitch.disabled).toBe(false));
  fireEvent.change(skill, { target: { value: "weekly-review" } });
  fireEvent.blur(skill);
  await waitFor(() => expect(scheduleSwitch.disabled).toBe(false));
  expect(section.queryByText(/queue the latest eligible run immediately/)).toBeNull();
  fireEvent.click(scheduleSwitch);
  expect(await section.findByRole("switch", { name: "Enable Self-compound", checked: true })).toBe(scheduleSwitch);
  fireEvent.click(scheduleSwitch);
  expect(await section.findByRole("switch", { name: "Enable Self-compound", checked: false })).toBe(scheduleSwitch);
  expect((await section.findByRole("status")).textContent).toBe("Self-compound disabled.");
  expect(configSet.mock.calls.map(([call]) => call)).toEqual([
    { projectId, key: "scheduleTime", value: "03:30" }, { projectId, key: "scheduleSkill", value: "example-compound" },
    { projectId, key: "scheduleSkill", value: "weekly-review" },
    { projectId, key: "scheduleEnabled", value: true }, { projectId, key: "scheduleEnabled", value: false },
  ]);
});

it("ignores a late schedule read from another project and explains the missing run manager", async () => {
  const second = { ...project, id: "proj_other", name: "Other example", managers: [] };
  let resolveFirst!: (value: unknown) => void;
  const pending = new Promise(resolve => { resolveFirst = resolve; });
  const screen = renderSlot(app.settingsSections[0], {}, { experimental_rpcContract: rpcContract, rpc: {
    projects: () => [project, second],
    "config.get": request => methods["config.get"].input.parse(request).key === "boardDisplay" ? { revision: 0, columns: null }
      : methods["config.get"].input.parse(request).projectId === projectId ? pending : configSchema.parse({ scheduleTime: "05:00", scheduleSkill: "example-compound" }),
  } });
  await selectOption(await screen.findByRole("combobox", { name: "Project" }), second.name);
  expect(await screen.findByDisplayValue("05:00")).toBeTruthy();
  await act(async () => { resolveFirst(configSchema.parse({ scheduleTime: "08:00", defaultManager: managerId })); });
  expect(screen.queryByDisplayValue("08:00")).toBeNull();
  expect((screen.getByRole("switch", { name: "Enable Self-compound", checked: false }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText("No project manager configured.")).toBeTruthy();
});

it("searches active project sessions and restores the default schedule manager", async () => {
  const alternate = makeThreadResponse({ id: "thr_schedule", projectId, title: "Nightly session", environmentId: "env_nightly", providerId: "codex" });
  const manager = makeThreadResponse({ id: managerId, projectId, title: "Release manager", environmentId: "env_example", providerId: "codex" });
  const elsewhere = makeThreadResponse({ id: "thr_elsewhere", projectId: "proj_other", title: "Other nightly session" });
  const archived = makeThreadResponse({ id: "thr_archived", projectId, title: "Archived nightly session", archivedAt: 1 });
  const list = vi.fn(async () => [manager, alternate, elsewhere, archived].map(thread => ({
    ...thread,
    activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 },
    environmentBranchName: null, environmentHostId: null, environmentIsWorktree: null,
    environmentName: null, environmentPath: null, environmentProviderId: null,
    environmentWorkspaceDisplayKind: "other" as const, hasPendingInteraction: false,
    runtime: { displayStatus: "idle" as const }, pinSortKey: null, queuedWork: "none" as const,
  })));
  const commands = vi.fn(async () => ({ commands: [] }));
  const set = vi.fn(() => null);
  const screen = renderSlot(app.settingsSections[0], {}, { experimental_rpcContract: rpcContract, rpc: {
    projects: () => [project],
    "config.get": request => methods["config.get"].input.parse(request).key === "boardDisplay" ? { revision: 0, columns: null }
      : configSchema.parse({ enabled: true, defaultManager: managerId, managers: [managerId] }),
    "config.set": set,
  }, sdk: { threads: { list, get: async ({ threadId }) => threadId === alternate.id ? alternate : manager }, projects: { commands } } });
  const useDefault = await screen.findByRole("switch", { name: "Use project's manager", checked: true });
  fireEvent.click(useDefault);
  expect(set).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Run session" }));
  const search = await documentScreen.findByRole("combobox", { name: "Search sessions" });
  fireEvent.change(search, { target: { value: "nightly" } });
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ projectId, archived: false }));
  expect(documentScreen.queryByRole("option", { name: /Other nightly|Archived nightly|Release manager/ })).toBeNull();
  fireEvent.click(await documentScreen.findByRole("option", { name: "Nightly session" }));
  await waitFor(() => expect(set).toHaveBeenCalledWith({ projectId, key: "scheduleManager", value: alternate.id }));
  await waitFor(() => expect(commands).toHaveBeenCalledWith({ projectId, environmentId: "env_nightly", provider: "codex" }));
  fireEvent.click(useDefault);
  expect(await screen.findByRole("switch", { name: "Use project's manager", checked: true })).toBe(useDefault);
  expect(set.mock.calls).toEqual([
    [{ projectId, key: "scheduleManager", value: alternate.id }], [{ projectId, key: "scheduleManager", value: null }],
  ]);
});

it("opens Review runs directly for the configured project", async () => {
  const rpc = { ...fixture(), "run.list": vi.fn(() => ({ items: [], nextOffset: null })) };
  const screen = renderSlot(app.navPanels[0], { subPath: `${projectId}/review/runs` }, { experimental_rpcContract: rpcContract, rpc });
  expect(await screen.findByText("No review runs to show.")).toBeTruthy();
  expect(rpc["run.list"]).toHaveBeenCalledWith(expect.objectContaining({ projectId }));
});

it("shows the Work Board runner and loads its skill catalog while retaining the session switch", async () => {
  const boardId = "thr_board";
  const commands = vi.fn(async () => ({ commands: [] }));
  const screen = renderSlot(app.settingsSections[0], {}, { experimental_rpcContract: rpcContract, rpc: {
    projects: () => [{ ...project, boardManagerId: boardId, managers: [...project.managers, { id: boardId, name: "Board manager", reachable: true }] }],
    "config.get": request => methods["config.get"].input.parse(request).key === "boardDisplay" ? { revision: 0, columns: null }
      : configSchema.parse({ enabled: true, defaultManager: managerId, managers: [managerId], boardProject: "board_example" }),
  }, sdk: { threads: { get: async ({ threadId }) => makeThreadResponse({ id: threadId, projectId, title: "Board manager", environmentId: "env_board", providerId: "codex" }) }, projects: { commands } } });
  expect(await screen.findByText("Board manager · from Work Board")).toBeTruthy();
  await waitFor(() => expect(commands).toHaveBeenCalledWith({ projectId, environmentId: "env_board", provider: "codex" }));
  expect(screen.getByRole("switch", { name: "Use project's manager", checked: true })).toBeTruthy();
});

it("prefers the local default manager in Self-compound when boardProject is unset and falls back to Work Board when defaultManager is null", async () => {
  const boardId = "thr_board";
  const commands = vi.fn(async () => ({ commands: [] }));
  let currentDefault: string | null = managerId;
  const screen = renderSlot(app.settingsSections[0], {}, { experimental_rpcContract: rpcContract, rpc: {
    projects: () => [{ ...project, boardManagerId: boardId, managers: [...project.managers, { id: boardId, name: "Board manager", reachable: true }] }],
    "config.get": request => methods["config.get"].input.parse(request).key === "boardDisplay" ? { revision: 0, columns: null }
      : configSchema.parse({ enabled: true, defaultManager: currentDefault, managers: currentDefault ? [currentDefault] : [], boardProject: null }),
  }, sdk: {
    threads: { get: async ({ threadId }) => makeThreadResponse({
      id: threadId, projectId,
      title: threadId === boardId ? "Board manager" : "Release manager",
      environmentId: threadId === boardId ? "env_board" : "env_local",
      providerId: "codex",
    }) },
    projects: { commands },
  } });
  expect(await screen.findByText("Release manager")).toBeTruthy();
  expect(screen.queryByText(/from Work Board/)).toBeNull();
  await waitFor(() => expect(commands).toHaveBeenCalledWith({ projectId, environmentId: "env_local", provider: "codex" }));
  screen.unmount();

  currentDefault = null;
  const fallbackScreen = renderSlot(app.settingsSections[0], {}, { experimental_rpcContract: rpcContract, rpc: {
    projects: () => [{ ...project, boardManagerId: boardId, managers: [{ id: boardId, name: "Board manager", reachable: true }] }],
    "config.get": request => methods["config.get"].input.parse(request).key === "boardDisplay" ? { revision: 0, columns: null }
      : configSchema.parse({ enabled: true, defaultManager: null, managers: [], boardProject: null }),
  }, sdk: {
    threads: { get: async ({ threadId }) => makeThreadResponse({
      id: threadId, projectId, title: "Board manager", environmentId: "env_board", providerId: "codex",
    }) },
    projects: { commands },
  } });
  expect(await fallbackScreen.findByText("Board manager · from Work Board")).toBeTruthy();
  await waitFor(() => expect(commands).toHaveBeenCalledWith({ projectId, environmentId: "env_board", provider: "codex" }));
});
