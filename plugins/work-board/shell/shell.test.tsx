// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { CompactViewportOverrideProvider } from "@/components/ui/hooks/use-compact-viewport";
import type { ExperimentalPanelTabs } from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeTask, navTab } from "../test-fixtures.js";
import type { Task } from "../shared/contract.js";

const app = await loadPluginApp(() => import("../app"));
const { parseTasksRoute, tasksRouteToSubPath } = await import("./routes.js");
const { pagerPosition } = await import("./topbar.js");
const {
  loadKanbanChoice,
  loadLastProjectId,
  loadLastRoute,
  loadViewMode,
  storeKanbanChoice,
  storeLastProjectId,
  storeLastRoute,
} = await import("./view-preference.js");
const { querySnapshotStorageKey, readQuerySnapshot, resetQuerySnapshotStateForTest, writeQuerySnapshot } =
  await import("./query-snapshot.js");

const tasksRegistration = app.navPanels[0]!;
const navigationView = navTab(app, "navigation");
const navigationRegistration = {
  ...tasksRegistration,
  component: navigationView.component,
};

beforeEach(() => { window.localStorage.clear(); window.sessionStorage.clear(); });
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const ownTab = (id: "navigation" | "kanban") => ({
  key: `tab-${id}`,
  title: id,
  status: null,
  closable: false,
  detail: {
    kind: "plugin" as const,
    pluginId: "test-plugin",
    tab: { id, context: { kind: "nav-panel" as const, panelId: "work-board" }, availability: "fixed" as const },
    params: null,
  },
});
const browserTab = { key: "tab-browser", title: "Docs", status: null, closable: true, detail: { kind: "browser" as const, url: "https://example.com" } };
/** A mutable native panel: mutate it and rerender to simulate host-side tab changes. */
function nativePanel(selectedKey: string | null, open = true, withNavigation = true) {
  const state = {
    open,
    selectedKey,
    tabs: [...(withNavigation ? [ownTab("navigation")] : []), ownTab("kanban"), browserTab],
  };
  return state as ExperimentalPanelTabs & { open: boolean; selectedKey: string | null };
}
const panelOptions = (panel: ExperimentalPanelTabs, overrides: Record<string, unknown> = {}) => ({
  experimental_panelTabs: panel,
  experimental_panel: { openTab: () => true, selectTab: () => true, close: () => true, ...overrides },
});
const pressed = async (slot: { findByRole: (role: "button", options: { name: string }) => Promise<HTMLElement> }, name: "List" | "Board") =>
  (await slot.findByRole("button", { name })).getAttribute("aria-pressed");

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const OTHER_PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP2";
const FOLDER_ID = "01HZZZZZZZZZZZZZZZZZZZZZF1";

const project = {
  id: PROJECT_ID,
  name: "Tasks Plugin",
  prefix: "TSK",
  nextTaskNumber: 5,
  color: "blue",
  folderId: FOLDER_ID,
  linkedBbProjectId: null,
  createdAt: "2026-07-15T00:00:00.000Z",
};

const folder = {
  id: FOLDER_ID,
  name: "bb",
  parentFolderId: null,
  createdAt: "2026-07-15T00:00:00.000Z",
};

function seededRpc(overrides: Record<string, unknown> = {}) {
  return {
    dodShow: () => ({ dod: null }),
    "config.get": (input: unknown) => ({ projectId: (input as { projectId: string }).projectId, values: { dodEnabled: "off" } }),
    listProjects: () => ({ projects: [project] }),
    listFolders: () => ({ folders: [folder] }),
    listPresets: () => ({ presets: [] }),
    sidebarSummary: () => ({
      projects: [{ projectId: PROJECT_ID, taskCount: 3, activeAgentCount: 1 }],
    }),
    listTasks: () => ({ tasks: [] }),
    getTaskByKey: () => ({ task: null }),
    ...overrides,
  };
}

const emptyRpc = seededRpc({
  listProjects: () => ({ projects: [] }),
  listFolders: () => ({ folders: [] }),
  sidebarSummary: () => ({ projects: [] }),
});

describe("tasks route grammar", () => {
  it("round-trips every route kind and decodes host-encoded subPaths", () => {
    const routes = [
      { kind: "all" },
      { kind: "active" },
      { kind: "manage" },
      { kind: "task", taskKey: "TSK-4" },
      { kind: "plan", taskKey: "TSK-4" },
      { kind: "project", projectId: PROJECT_ID, view: "list" },
      { kind: "project", projectId: PROJECT_ID, view: "board" },
      { kind: "project", projectId: PROJECT_ID, view: null },
    ] as const;
    for (const route of routes) {
      expect(parseTasksRoute(tasksRouteToSubPath(route))).toEqual(route);
    }
    expect(parseTasksRoute(`${PROJECT_ID}%3Fview%3Dboard`)).toEqual({
      kind: "project",
      projectId: PROJECT_ID,
      view: "board",
    });
    expect(tasksRouteToSubPath({ kind: "plan", taskKey: "EXA-1" })).toBe("task/EXA-1/plan");
    expect(parseTasksRoute("task/EXA-1/plan/")).toEqual({ kind: "plan", taskKey: "EXA-1" });
    expect(parseTasksRoute("task%2FEXA-1%2Fplan")).toEqual({ kind: "plan", taskKey: "EXA-1" });
    expect(parseTasksRoute("task/EXA-1/other")).toEqual({ kind: "task", taskKey: "EXA-1" });
    expect(parseTasksRoute("")).toEqual({ kind: "all" });
    expect(parseTasksRoute(`${PROJECT_ID}?view=kanban`)).toEqual({
      kind: "project",
      projectId: PROJECT_ID,
      view: null,
    });
  });
});

describe("project view preference", () => {
  const openProject = (subPath: string, options: Record<string, unknown> = {}) =>
    renderSlot(
      app.navPanels[0]!,
      { subPath },
      { rpc: seededRpc({ listLabels: () => ({ labels: [] }) }), ...options },
    );

  it("restores the remembered view when the URL names none and shows the board in the main area", async () => {
    const listed = openProject(`${PROJECT_ID}?view=list`, panelOptions(nativePanel("tab-navigation")));
    expect(listed.getByRole("button", { name: "Work Board settings" })).toBeTruthy();
    fireEvent.click(await listed.findByRole("button", { name: "Board" }));
    expect(listed.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "work-board",
      options: { subPath: `${PROJECT_ID}?view=board`, replace: true },
    });
    listed.lifecycle.unmount();

    const reopened = openProject(PROJECT_ID, panelOptions(nativePanel("tab-navigation")));
    await reopened.findByRole("button", { name: "New Todo task" });
    expect(await pressed(reopened, "Board")).toBe("true");
    expect(reopened.inspection.experimental_panelCalls).toEqual([]);
  });

  it("keeps per-project choices apart and defaults unseen projects to the last one used", async () => {
    const slot = openProject(`${PROJECT_ID}?view=list`, panelOptions(nativePanel("tab-navigation")));
    fireEvent.click(await slot.findByRole("button", { name: "Board" }));
    slot.lifecycle.unmount();

    expect(loadViewMode(PROJECT_ID)).toBe("board");
    expect(loadViewMode(OTHER_PROJECT_ID)).toBe("board");

    const other = renderSlot(
      app.navPanels[0]!,
      { subPath: `${OTHER_PROJECT_ID}?view=list` },
      { rpc: seededRpc({ listProjects: () => ({ projects: [project, { ...project, id: OTHER_PROJECT_ID, prefix: "OTH" }] }) }), ...panelOptions(nativePanel("tab-navigation")) },
    );
    fireEvent.click(await other.findByRole("button", { name: "List" }));
    expect(loadViewMode(OTHER_PROJECT_ID)).toBe("list");
    expect(loadViewMode(PROJECT_ID)).toBe("board");
  });

  it("navigates from the sidebar without pinning a view", async () => {
    const slot = renderSlot(
      navigationRegistration,
      { subPath: "all" },
      { rpc: seededRpc({ listLabels: () => ({ labels: [] }) }) },
    );
    fireEvent.click(await slot.findByText("Tasks Plugin"));
    expect(loadLastProjectId()).toBe(PROJECT_ID);
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "work-board",
      options: { subPath: PROJECT_ID },
    });
  });

  it("switches projects from the project name in the top bar", async () => {
    const other = { ...project, id: OTHER_PROJECT_ID, name: "Other Project", prefix: "OTH" };
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: PROJECT_ID },
      { rpc: seededRpc({ listLabels: () => ({ labels: [] }), listProjects: () => ({ projects: [project, other] }) }) },
    );
    const trigger = await slot.findByRole("button", { name: "Switch project" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await slot.findByRole("menuitem", { name: "Other Project" }));
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "work-board",
      options: { subPath: OTHER_PROJECT_ID },
    });
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await slot.findByRole("menuitem", { name: "All tasks" }));
    expect(slot.navigateCalls.at(-1)).toEqual({
      method: "toPluginPanel",
      path: "work-board",
      options: { subPath: "all" },
    });
  });

  it("switches from All tasks to a project in the top bar", async () => {
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      { rpc: seededRpc({ listLabels: () => ({ labels: [] }) }) },
    );
    fireEvent.keyDown(await slot.findByRole("button", { name: "Switch project" }), { key: "Enter" });
    expect(slot.getByRole("menuitem", { name: "All tasks" }).getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(slot.getByRole("menuitem", { name: "Tasks Plugin" }));
    expect(slot.navigateCalls.at(-1)).toEqual({
      method: "toPluginPanel",
      path: "work-board",
      options: { subPath: PROJECT_ID },
    });
  });

  it("Manage's Back returns to the view it was opened from", async () => {
    const slot = openProject(PROJECT_ID);
    await slot.findByRole("button", { name: "Switch project" });
    slot.lifecycle.rerender(<tasksRegistration.component subPath="manage" />);
    fireEvent.click(await slot.findByRole("button", { name: "Back" }));
    expect(slot.navigateCalls.at(-1)).toEqual({
      method: "toPluginPanel",
      path: "work-board",
      options: { subPath: `${PROJECT_ID}?view=board` },
    });
  });

  it("still toggles when client storage rejects writes", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is disabled", "SecurityError");
    });
    const slot = openProject(`${PROJECT_ID}?view=list`, panelOptions(nativePanel("tab-navigation")));
    fireEvent.click(await slot.findByRole("button", { name: "Board" }));
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "work-board",
      options: { subPath: `${PROJECT_ID}?view=board`, replace: true },
    });
  });
});

describe("startup screen", () => {
  it("shares one in-flight listProjects read across mounted surfaces", async () => {
    let resolveProjects!: (value: { projects: (typeof project)[] }) => void;
    const projects = new Promise<{ projects: (typeof project)[] }>((resolve) => { resolveProjects = resolve; });
    let reads = 0;
    const rpc = seededRpc({ listProjects: () => { reads++; return projects; } });
    const first = renderSlot(navigationRegistration, { subPath: "" }, { rpc });
    const second = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc });
    expect(reads).toBe(1);
    resolveProjects({ projects: [project] });
    await first.findByText(project.name);
    second.lifecycle.unmount();
  });

  it("does not let a read started after a change join one started before it", async () => {
    let resolveProjects!: (value: { projects: (typeof project)[] }) => void;
    const projects = new Promise<{ projects: (typeof project)[] }>((resolve) => { resolveProjects = resolve; });
    let reads = 0;
    const rpc = seededRpc({ listProjects: () => { reads++; return projects; } });
    const first = renderSlot(navigationRegistration, { subPath: "" }, { rpc });
    expect(reads).toBe(1);
    await first.emitRealtime("projects:changed", { projectId: PROJECT_ID });
    const second = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc });
    await waitFor(() => expect(reads).toBeGreaterThan(1));
    resolveProjects({ projects: [project] });
    second.lifecycle.unmount();
  });
  const rpc = seededRpc({
    listProjects: () => ({ projects: [project, { ...project, id: OTHER_PROJECT_ID, name: "Other project", prefix: "OTH" }] }),
    listLabels: () => ({ labels: [] }),
  });

  it("reopens the last visited project with the native board even if it was viewed as a list", async () => {
    const visited = renderSlot(tasksRegistration, { subPath: `${OTHER_PROJECT_ID}?view=list` }, { rpc });
    await waitFor(() => expect(loadLastProjectId()).toBe(OTHER_PROJECT_ID));
    visited.lifecycle.unmount();
    // A new app session: within one session the panel resumes its exact last location instead.
    window.sessionStorage.clear();
    const reopened = renderSlot(tasksRegistration, { subPath: "" }, { rpc, ...panelOptions(nativePanel("tab-navigation")) });
    await waitFor(() => expect(reopened.navigateCalls).toContainEqual({ method: "toPluginPanel", path: "work-board", options: { subPath: `${OTHER_PROJECT_ID}?view=board`, replace: true } }));
    expect(reopened.inspection.experimental_panelCalls).toEqual([]);
  });

  it.each(["all", "active", "last-project-list"])("uses the %s setting on the root route", async (defaultScreen) => {
    const slot = renderSlot(tasksRegistration, { subPath: "" }, { rpc: { ...rpc, getBoardPreferences: () => ({ defaultScreen }) } });
    const subPath = defaultScreen === "last-project-list" ? `${PROJECT_ID}?view=list` : defaultScreen;
    await waitFor(() => expect(slot.navigateCalls).toContainEqual({ method: "toPluginPanel", path: "work-board", options: { subPath, replace: true } }));
  });

  it("keeps an explicit all-tasks link and a task deep link unchanged", async () => {
    for (const subPath of ["all", "task/TSK-4"]) {
      const slot = renderSlot(tasksRegistration, { subPath }, { rpc });
      await waitFor(() => expect(slot.rpcCalls.some(({ method }) => method === "listProjects")).toBe(true));
      expect(slot.navigateCalls).toEqual([]);
      slot.lifecycle.unmount();
    }
  });
});

describe("resource lock chips", () => {
  const kanbanTab = navTab(app, "kanban");
  const lock = {
    name: "dev",
    holderThreadId: "thr_holder",
    holderTitle: "Dev QA run",
    taskKey: "TSK-1",
    reason: "dev QA TSK-1",
    acquiredAt: new Date(Date.now() - 25 * 60_000).toISOString(),
    expiresAt: null,
    stale: null,
  };

  it("shows a chip per held lock in the project header and the side panel", async () => {
    const rpc = seededRpc({ listLocks: () => ({ locks: [lock] }) });
    const main = renderSlot(tasksRegistration, { subPath: `${PROJECT_ID}?view=list` }, { rpc });
    const chip = await main.findByRole("button", { name: /dev · Dev QA run · dev QA TSK-1 · 25 min/ });
    expect(chip.getAttribute("data-state")).toBe("closed");
    expect(chip.querySelector('[data-state="warning"]')).toBeNull();
    main.lifecycle.unmount();

    const panel = renderSlot({ component: kanbanTab.component }, { subPath: PROJECT_ID }, { rpc });
    await panel.findByRole("button", { name: /dev · Dev QA run/ });
  });

  it("renders nothing without locks and flags a stale lock", async () => {
    const empty = renderSlot(tasksRegistration, { subPath: `${PROJECT_ID}?view=list` }, {
      rpc: seededRpc({ listLocks: () => ({ locks: [] }) }),
    });
    await waitFor(() => expect(empty.rpcCalls.some(({ method }) => method === "listLocks")).toBe(true));
    expect(empty.queryByText(/dev ·/)).toBeNull();
    empty.lifecycle.unmount();

    const stale = renderSlot(tasksRegistration, { subPath: `${PROJECT_ID}?view=list` }, {
      rpc: seededRpc({ listLocks: () => ({ locks: [{ ...lock, stale: "thread_failed" }] }) }),
    });
    const staleChip = await stale.findByRole("button", { name: /dev · Dev QA run/ });
    expect(staleChip.getAttribute("data-state")).toBe("closed");
    expect(staleChip.querySelector('[data-state="warning"]')).not.toBeNull();
  });

  it("opens details with the holder thread link and force-releases with a reason", async () => {
    const releaseLock = vi.fn(() => ({ ok: true, lock: null }));
    const slot = renderSlot(tasksRegistration, { subPath: `${PROJECT_ID}?view=list` }, {
      rpc: seededRpc({ listLocks: () => ({ locks: [lock] }), releaseLock }),
    });
    fireEvent.click(await slot.findByRole("button", { name: /dev · Dev QA run/ }));
    const release = await slot.findByRole("button", { name: "Release (force)" });
    expect(release).toHaveProperty("disabled", true);
    fireEvent.change(slot.getByLabelText("Release reason"), { target: { value: "holder is gone" } });
    fireEvent.click(slot.getByRole("button", { name: "Dev QA run" }));
    expect(slot.navigateCalls).toContainEqual({ method: "toThread", threadId: "thr_holder" });
    fireEvent.click(release);
    await waitFor(() => expect(releaseLock).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      name: "dev",
      threadId: null,
      force: true,
      reason: "holder is gone",
    }));
  });
});

describe("kanban side panel", () => {
  const kanbanTab = navTab(app, "kanban");

  const openMain = (subPath: string, panel: ExperimentalPanelTabs, overrides: Record<string, unknown> = {}, rpc = seededRpc()) =>
    renderSlot(tasksRegistration, { subPath }, { rpc, ...panelOptions(panel, overrides) });
  const rerenderMain = (slot: ReturnType<typeof openMain>, subPath: string) =>
    slot.lifecycle.rerender(<tasksRegistration.component subPath={subPath} />);
  const panelCalls = (slot: ReturnType<typeof openMain>) => slot.inspection.experimental_panelCalls;

  it("Board and List switch the main area between board and list without touching the side panel", async () => {
    const slot = openMain(`${PROJECT_ID}?view=list`, nativePanel("tab-navigation"));
    expect(await pressed(slot, "List")).toBe("true");
    fireEvent.click(await slot.findByRole("button", { name: "Board" }));
    expect(slot.navigateCalls).toContainEqual({ method: "toPluginPanel", path: "work-board", options: { subPath: `${PROJECT_ID}?view=board`, replace: true } });
    expect(loadViewMode(PROJECT_ID)).toBe("board");
    rerenderMain(slot, `${PROJECT_ID}?view=board`);
    expect(await pressed(slot, "Board")).toBe("true");
    await slot.findByRole("button", { name: "New Todo task" });
    fireEvent.click(slot.getByRole("button", { name: "List" }));
    expect(slot.navigateCalls).toContainEqual({ method: "toPluginPanel", path: "work-board", options: { subPath: `${PROJECT_ID}?view=list`, replace: true } });
    expect(panelCalls(slot)).toEqual([]);
  });

  it("keeps the toggle on the main area while the side panel shows the kanban tab", async () => {
    const slot = openMain(`${PROJECT_ID}?view=list`, nativePanel("tab-kanban"));
    expect(await pressed(slot, "List")).toBe("true");
    expect(await pressed(slot, "Board")).toBe("false");
    expect(panelCalls(slot)).toEqual([]);
  });

  it("a task route opens its project in the chosen view", async () => {
    const slot = openMain("task/TSK-4", nativePanel("tab-navigation"));
    fireEvent.click(await slot.findByRole("button", { name: "Board" }));
    expect(slot.navigateCalls).toContainEqual({ method: "toPluginPanel", path: "work-board", options: { subPath: `${PROJECT_ID}?view=board` } });
    expect(panelCalls(slot)).toEqual([]);
  });

  it.each(["scheduled", "scheduled?tab=history"])("opens All for the retired %s link", path => {
    expect(parseTasksRoute(path)).toEqual({ kind: "all" });
    const slot = openMain(path, nativePanel("tab-navigation"));
    expect(slot.queryByRole("button", { name: "Scheduled" })).toBeNull();
  });

  it("keeps the right-board creation dialog in its pane", async () => {
    const slot = renderSlot({ component: kanbanTab.component }, { subPath: PROJECT_ID }, { rpc: seededRpc() });
    fireEvent.click(await slot.findByRole("button", { name: "New Todo task" }));
    const dialog = await slot.findByRole("dialog");
    expect(dialog.closest("[data-dialog-scope]")).toBeTruthy();
  });

  it("omits the Scheduled action on the right board", async () => {
    const slot = renderSlot({ component: kanbanTab.component }, { subPath: PROJECT_ID }, { rpc: seededRpc(), ...panelOptions(nativePanel("tab-kanban")) });
    const region = await slot.findByRole("region", { name: "Project kanban" });
    expect(await within(region).findByText("In Review")).toBeTruthy();
    expect(within(region).queryByRole("button", { name: "Scheduled" })).toBeNull();
  });

  it("renders a live board and follows the project while the main page shows a task", async () => {
    const task = makeTask({ title: "Visible on both views" });
    const slot = renderSlot({ component: kanbanTab.component }, { subPath: "task/TSK-1" }, {
      rpc: seededRpc({
        listTasks: () => ({ tasks: [task] }),
        getTask: () => ({ task }),
        listLabels: () => ({ labels: [] }),
        listAttachments: () => ({ attachments: [] }),
        listTaskThreads: () => ({ taskThreads: [] }),
      }),
    });
    const region = await slot.findByRole("region", { name: "Project kanban" });
    expect(within(region).getByText(project.name)).toBeTruthy();
    await slot.findByText("Visible on both views");
    task.title = "Updated on the board";
    await slot.behavior.emitRealtime("tasks:changed", { taskId: task.id, projectId: PROJECT_ID });
    await slot.findByText("Updated on the board");
  });

  it("opens the recap request from Kanban in the central plan route", async () => {
    const task = makeTask({ title: "Awaiting overview" });
    const slot = renderSlot({ component: kanbanTab.component }, { subPath: PROJECT_ID }, { rpc: seededRpc({
      listTasks: () => ({ tasks: [task] }),
      questionCounts: () => ({ counts: [{ taskId: task.id, unanswered: 0, decisions: 0, checks: 0, waitingOnOwner: true, recapWaiting: true, newestUnansweredAt: null }] }),
    }) });
    fireEvent.click(await slot.findByTestId("recap-request"));
    expect(slot.navigateCalls).toContainEqual({ method: "toPluginPanel", path: "work-board", options: { subPath: "task/TSK-1/plan" } });
  });

  describe("project picker", () => {
    const other = { ...project, id: OTHER_PROJECT_ID, name: "Other Board", prefix: "OTH", color: "red" };
    const twoProjects = () => seededRpc({ listProjects: () => ({ projects: [project, other] }) });
    const openPanel = (subPath: string, rpc = twoProjects()) => renderSlot({ component: kanbanTab.component }, { subPath }, { rpc });
    const rerenderPanel = (slot: ReturnType<typeof openPanel>, subPath: string) => slot.lifecycle.rerender(<kanbanTab.component subPath={subPath} />);
    const picker = (slot: ReturnType<typeof openPanel>) => slot.findByRole("button", { name: "Board project" });
    const shown = async (slot: ReturnType<typeof openPanel>, name: string) => { await waitFor(() => expect(within(within(slot.container).getByRole("region", { name: "Project kanban" })).getByRole("button", { name: "Board project" }).textContent).toContain(name)); };
    const choose = async (slot: ReturnType<typeof openPanel>, name: string) => {
      fireEvent.keyDown(await picker(slot), { key: "ArrowDown" });
      fireEvent.click(await slot.findByRole("menuitem", { name }));
    };

    it("shows the last project on All tasks and switches only the panel when another is chosen", async () => {
      storeLastProjectId(PROJECT_ID);
      const slot = openPanel("all");
      await shown(slot, "Tasks Plugin");
      fireEvent.keyDown(await picker(slot), { key: "ArrowDown" });
      expect((await slot.findByRole("menuitem", { name: "Tasks Plugin" })).getAttribute("aria-disabled")).toBe("true");
      expect(slot.queryByRole("menuitem", { name: "All tasks" })).toBeNull();
      fireEvent.click(slot.getByRole("menuitem", { name: "Other Board" }));
      await shown(slot, "Other Board");
      expect(slot.navigateCalls).toEqual([]);
      expect(loadLastProjectId()).toBe(PROJECT_ID);
    });

    it("follows the main area to another project or task", async () => {
      const slot = openPanel(PROJECT_ID);
      await shown(slot, "Tasks Plugin");
      rerenderPanel(slot, OTHER_PROJECT_ID);
      await shown(slot, "Other Board");
      rerenderPanel(slot, "task/TSK-1");
      await shown(slot, "Tasks Plugin");
    });

    it("keeps a pick on cross-project views and restores the followed project when the main area returns", async () => {
      const slot = openPanel(PROJECT_ID);
      await shown(slot, "Tasks Plugin");
      await choose(slot, "Other Board");
      await shown(slot, "Other Board");
      rerenderPanel(slot, PROJECT_ID);
      await shown(slot, "Other Board");
      rerenderPanel(slot, "all");
      await shown(slot, "Other Board");
      rerenderPanel(slot, PROJECT_ID);
      await shown(slot, "Tasks Plugin");
    });

    it("follows a route change made while the panel was unmounted", async () => {
      const first = openPanel(PROJECT_ID);
      await shown(first, "Tasks Plugin");
      first.lifecycle.unmount();
      const second = openPanel(OTHER_PROJECT_ID);
      await shown(second, "Other Board");
    });
  });

  describe("tasks open in the panel", () => {
    const other = { ...project, id: OTHER_PROJECT_ID, name: "Other Board", prefix: "OTH", color: "red" };
    const first = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT1", title: "First card" });
    const parent = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT2", key: "TSK-2", number: 2, title: "Parent card", position: 1 });
    const child = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT3", key: "TSK-3", number: 3, title: "Child card", parentTaskId: parent.id, position: 2 });
    const foreign = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZO1", projectId: OTHER_PROJECT_ID, key: "OTH-1", number: 1, title: "Foreign card" });
    const everyTask = [first, parent, child, foreign];
    const rpc = () => seededRpc({
      listProjects: () => ({ projects: [project, other] }),
      listTasks: (input: { projectId?: string; parentTaskId?: string } | null) => ({ tasks: everyTask.filter((task) => (input?.projectId ? task.projectId === input.projectId : true) && (input?.parentTaskId ? task.parentTaskId === input.parentTaskId : true)) }),
      getTaskByKey: (input: { taskKey: string }) => ({ task: everyTask.find((task) => task.key === input.taskKey) ?? null }),
      getActiveCardLimit: () => ({
        count: 1, limit: 5, pending: 0, overLimit: false, verified: true, revision: 1, enablement: { allowed: true },
        holders: [{ taskId: first.id, key: first.key, title: first.title, reasons: ["lead"] }],
      }),
      listTaskDependencies: () => ({ blockedBy: [], blocks: [] }),
      listLabels: () => ({ labels: [] }),
      listAttachments: () => ({ attachments: [] }),
      listTaskThreads: () => ({ taskThreads: [] }),
      listTaskPullRequests: () => ({ pullRequests: [], unavailableThreadIds: [] }),
      listQuestions: () => ({ questions: [] }),
      listComments: () => ({ comments: [] }),
      listBbProjects: () => ({ bbProjects: [] }),
      listTaskCardMeta: () => ({ metadata: [] }),
    });
    const openPanel = (subPath: string) => renderSlot({ component: kanbanTab.component }, { subPath }, { rpc: rpc() });
    const rerender = (slot: ReturnType<typeof openPanel>, subPath: string) => slot.lifecycle.rerender(<kanbanTab.component subPath={subPath} />);
    const region = (slot: ReturnType<typeof openPanel>) => slot.findByRole("region", { name: "Project kanban" });
    const shown = async (slot: ReturnType<typeof openPanel>, name: string) => { await waitFor(() => expect(within(within(slot.container).getByRole("region", { name: "Project kanban" })).getByRole("button", { name: "Board project" }).textContent).toContain(name)); };
    const openFirst = async (slot: ReturnType<typeof openPanel>) => {
      fireEvent.click(await within(await region(slot)).findByText("First card"));
      return slot.findByRole("textbox", { name: "Task title" });
    };
    const stored = () => loadKanbanChoice();

    it.each([false, true])("opens a holder from Active cards inside the Kanban panel (compact: %s)", async (compact) => {
      const component = ({ subPath }: { subPath: string }) => (
        <CompactViewportOverrideProvider isCompactViewport={compact}>
          <kanbanTab.component subPath={subPath} />
        </CompactViewportOverrideProvider>
      );
      const slot = renderSlot({ component }, { subPath: PROJECT_ID }, { rpc: rpc() });
      const trigger = await within(await region(slot)).findByRole("button", { name: "Active cards: 1 of 5 active" });
      expect(trigger.textContent).toBe("1 of 5");
      fireEvent.click(trigger);
      const popover = await slot.findByRole("dialog");
      fireEvent.click(await within(popover).findByRole("button", { name: /TSK-1 First card/ }));
      expect(await within(await region(slot)).findByRole("textbox", { name: "Task title" })).toBeTruthy();
      expect(stored()).toMatchObject({ open: { kind: "task", taskKey: "TSK-1" } });
      expect(slot.navigateCalls).toEqual([]);
    });

    it("opens a clicked card in the tab, with no main-area navigation, and Back returns to the board of the same project", async () => {
      const slot = openPanel(PROJECT_ID);
      await openFirst(slot);
      expect(slot.navigateCalls).toEqual([]);
      expect(within(await region(slot)).queryByRole("button", { name: "Board project" })).toBeNull();
      expect(stored()).toMatchObject({ open: { kind: "task", taskKey: "TSK-1" } });
      fireEvent.click(await slot.findByRole("button", { name: "Back to board" }));
      await shown(slot, "Tasks Plugin");
      expect(await slot.findByText("First card")).toBeTruthy();
      expect(stored()?.open).toBeUndefined();
      expect(slot.navigateCalls).toEqual([]);
    });

    it("opens the task in the main area from the arrow beside the task", async () => {
      const slot = openPanel(PROJECT_ID);
      await openFirst(slot);
      fireEvent.click(await slot.findByRole("button", { name: "Open TSK-1 in Tasks" }));
      expect(slot.navigateCalls).toContainEqual({ method: "toPluginPanel", path: "work-board", options: { subPath: "task/TSK-1" } });
    });

    it("keeps an open task when the main area changes project, and Back shows the followed project's board", async () => {
      const slot = openPanel(PROJECT_ID);
      await openFirst(slot);
      rerender(slot, OTHER_PROJECT_ID);
      await waitFor(() => expect(stored()).toMatchObject({ projectId: OTHER_PROJECT_ID, followed: OTHER_PROJECT_ID, open: { kind: "task", taskKey: "TSK-1" } }));
      expect(slot.getByRole("textbox", { name: "Task title" })).toBeTruthy();
      fireEvent.click(await slot.findByRole("button", { name: "Back to board" }));
      await shown(slot, "Other Board");
      expect(await slot.findByText("Foreign card")).toBeTruthy();
    });

    it("restores an open task after a remount, also when the main area changed project meanwhile", async () => {
      const slot = openPanel(PROJECT_ID);
      await openFirst(slot);
      slot.lifecycle.unmount();
      const again = openPanel(PROJECT_ID);
      expect(await again.findByRole("textbox", { name: "Task title" })).toBeTruthy();
      again.lifecycle.unmount();
      // The route changed while the tab was away: the task stays open, and Back shows the followed project.
      const moved = openPanel(OTHER_PROJECT_ID);
      expect(await moved.findByRole("textbox", { name: "Task title" })).toBeTruthy();
      fireEvent.click(await moved.findByRole("button", { name: "Back to board" }));
      await shown(moved, "Other Board");
    });

    it("opens a sub-task clicked on a board card in the tab", async () => {
      const slot = openPanel(PROJECT_ID);
      fireEvent.click(await within(await region(slot)).findByRole("button", { name: /Sub-tasks/ }));
      fireEvent.click(await slot.findByRole("button", { name: "Open sub-task TSK-3: Child card" }));
      await waitFor(() => expect(stored()).toMatchObject({ open: { kind: "task", taskKey: "TSK-3" } }));
      expect(slot.navigateCalls).toEqual([]);
      expect(await slot.findByRole("button", { name: "Back to board" })).toBeTruthy();
    });

    it("keeps a stored open task when mounted on the project the panel already follows", async () => {
      storeKanbanChoice({ projectId: PROJECT_ID, followed: PROJECT_ID, open: { kind: "task", taskKey: "TSK-1" } });
      const slot = openPanel(PROJECT_ID);
      await slot.findByRole("textbox", { name: "Task title" });
      expect(stored()).toMatchObject({ open: { kind: "task", taskKey: "TSK-1" } });
    });

    it("returns from a saved plan to its task and then to the board after remount", async () => {
      storeKanbanChoice({ projectId: PROJECT_ID, followed: PROJECT_ID, open: { kind: "plan", taskKey: "TSK-1" } });
      const slot = openPanel(PROJECT_ID);
      await within(slot.container).findByRole("button", { name: "Back to TSK-1" });
      slot.unmount();
      const again = openPanel(PROJECT_ID);
      fireEvent.click(await within(again.container).findByRole("button", { name: "Back to TSK-1" }));
      await within(again.container).findByRole("button", { name: "Back to board" });
      expect(stored()).toMatchObject({ open: { kind: "task", taskKey: "TSK-1" } });
      fireEvent.click(within(again.container).getByRole("button", { name: "Back to board" }));
      await shown(again, "Tasks Plugin");
      expect(stored()?.open).toBeUndefined();
      again.unmount();
      const board = openPanel(PROJECT_ID);
      await shown(board, "Tasks Plugin");
    });

    it("ignores a malformed open value and shows the board", async () => {
      window.sessionStorage.setItem("bb-work-board:kanban-project", JSON.stringify({ projectId: PROJECT_ID, followed: PROJECT_ID, open: { kind: "task", taskKey: "not a key" } }));
      const slot = openPanel(PROJECT_ID);
      await shown(slot, "Tasks Plugin");
    });
  });

  it("shows a useful empty state without projects", async () => {
    const slot = renderSlot({ component: kanbanTab.component }, { subPath: "all" }, { rpc: emptyRpc });
    await slot.findByText(/create a project/i);
  });
});

function pagerTask(key: string, status: Task["status"], position: number) {
  return makeTask({
    id: `01HZZZZZZZZZZZZZZZZZZZZ${key.replace("-", "")}`,
    projectId: PROJECT_ID,
    number: position,
    key,
    title: key,
    status,
    position,
  });
}

describe("task pager", () => {
  const tasks = [
    pagerTask("TSK-3", "done", 1),
    pagerTask("TSK-1", "in_progress", 1),
    pagerTask("TSK-2", "todo", 1),
    pagerTask("TSK-4", "todo", 2),
  ];

  it("orders siblings like the list view and exposes neighbors", () => {
    expect(pagerPosition(tasks, "TSK-4")).toEqual({
      index: 2,
      total: 4,
      prevKey: "TSK-2",
      nextKey: "TSK-1",
    });
    expect(pagerPosition(tasks, "tsk-2")).toMatchObject({
      index: 1,
      prevKey: null,
    });
    expect(pagerPosition(tasks, "TSK-3")).toMatchObject({
      index: 4,
      nextKey: null,
    });
  });

  it("has no position for unknown keys", () => {
    expect(pagerPosition(tasks, "TSK-99")).toBeNull();
    expect(pagerPosition([], "TSK-1")).toBeNull();
  });

  it("renders n / m on the task route and steps to the next sibling", async () => {
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-4" },
      {
        rpc: seededRpc({
          listTasks: () => ({ tasks }),
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listQuestions: () => ({ questions: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    await slot.findByText("2 / 4");
    fireEvent.click(slot.getByRole("button", { name: "Next task" }));
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "work-board",
      options: { subPath: "task/TSK-1" },
    });
  });
});

describe("tasks app shell", () => {
  it("does not treat the first connection as a reconnect", async () => {
    let requests = 0;
    let title = "Initial connection title";
    const task = {
      ...pagerTask("TSK-4", "todo", 1),
      description: "",
      labelIds: [],
    };
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      {
        realtimeConnectionState: "connecting",
        rpc: seededRpc({
          listTasks: () => {
            requests += 1;
            return { tasks: [{ ...task, title }] };
          },
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listQuestions: () => ({ questions: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    await slot.findByText("Initial connection title");
    const initialRequests = requests;
    expect(initialRequests).toBeGreaterThan(0);

    await slot.behavior.setRealtimeConnectionState("connected");
    expect(requests).toBe(initialRequests);

    title = "Recovered from connecting state";
    await slot.behavior.setRealtimeConnectionState("connecting");
    await slot.behavior.setRealtimeConnectionState("connected");
    await slot.findByText("Recovered from connecting state");
    expect(requests).toBeGreaterThan(initialRequests);
  });

  it("recovers when the shell mounts during an existing outage", async () => {
    let serverAvailable = false;
    const task = {
      ...pagerTask("TSK-4", "todo", 1),
      title: "Loaded after existing outage",
      description: "",
      labelIds: [],
    };
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      {
        realtimeConnectionState: "reconnecting",
        rpc: seededRpc({
          listTasks: async () => {
            if (!serverAvailable) throw new Error("server unavailable");
            return { tasks: [task] };
          },
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listQuestions: () => ({ questions: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    await waitFor(() =>
      expect(
        slot.inspection.rpcCalls.some((call) => call.method === "listTasks"),
      ).toBe(true),
    );
    expect(slot.queryByText("Loaded after existing outage")).toBeNull();

    serverAvailable = true;
    await slot.behavior.setRealtimeConnectionState("connected");
    await slot.findByText("Loaded after existing outage");
  });

  it("resyncs the task list after reconnect and supports manual refresh", async () => {
    let title = "Stale list title";
    const task = {
      ...pagerTask("TSK-4", "todo", 1),
      title,
      description: "",
      labelIds: [],
    };
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      {
        rpc: seededRpc({
          listTasks: () => ({ tasks: [{ ...task, title }] }),
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listQuestions: () => ({ questions: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    await slot.findByText("Stale list title");

    title = "Recovered list title";
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    expect(slot.queryByText("Recovered list title")).toBeNull();
    await slot.behavior.setRealtimeConnectionState("connected");
    await slot.findByText("Recovered list title");

    title = "Manually refreshed list title";
    fireEvent.click(slot.getByRole("button", { name: "Refresh tasks" }));
    await slot.findByText("Manually refreshed list title");
  });

  it("shares manual refresh across the page and right-panel queries", async () => {
    let listTaskCalls = 0;
    let listProjectCalls = 0;
    let holdProjects = false;
    let releaseProjects: (() => void) | undefined;
    const page = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      {
        rpc: seededRpc({
          listTasks: () => {
            listTaskCalls += 1;
            return { tasks: [] };
          },
        }),
      },
    );
    const panel = renderSlot(
      navigationRegistration,
      { subPath: "all" },
      {
        rpc: seededRpc({
          listProjects: async () => {
            listProjectCalls += 1;
            if (holdProjects) {
              await new Promise<void>((resolve) => {
                releaseProjects = resolve;
              });
            }
            return { projects: [project] };
          },
        }),
      },
    );
    await page.findByRole("button", { name: "Refresh tasks" });
    await panel.findByText("Tasks Plugin");
    const initialTaskCalls = listTaskCalls;
    const initialProjectCalls = listProjectCalls;

    holdProjects = true;
    const refresh = page.getByRole("button", {
      name: "Refresh tasks",
    }) as HTMLButtonElement;
    fireEvent.click(refresh);

    await waitFor(() =>
      expect(listTaskCalls).toBeGreaterThan(initialTaskCalls),
    );
    await waitFor(() =>
      expect(listProjectCalls).toBeGreaterThan(initialProjectCalls),
    );
    expect(refresh.disabled).toBe(true);
    const taskCallsWhilePanelPending = listTaskCalls;
    fireEvent.click(refresh);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listTaskCalls).toBe(taskCallsWhilePanelPending);

    releaseProjects?.();
    await waitFor(() => expect(refresh.disabled).toBe(false));
  });

  it("single-flights manual refresh against deferred RPCs and keeps geometry stable", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const waitUntil = async <T,>(check: () => T, maxMs = 8_000): Promise<T> => {
      let lastError: unknown;
      for (let elapsed = 0; elapsed <= maxMs; elapsed += 50) {
        try { return check(); } catch (error) { lastError = error; }
        await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      }
      throw lastError;
    };
    let listTasksCalls = 0;
    let title = "Flight title A";
    let holdListTasks = false;
    const pendingResolvers: Array<() => void> = [];
    const releaseAllPending = () => {
      const resolvers = pendingResolvers.splice(0, pendingResolvers.length);
      for (const resolve of resolvers) resolve();
    };
    const task = {
      ...pagerTask("TSK-4", "todo", 1),
      title,
      description: "",
      labelIds: [],
    };
    try {
      const slot = renderSlot(
        app.navPanels[0]!,
        { subPath: "all" },
        {
          rpc: seededRpc({
            listTasks: () => {
              listTasksCalls += 1;
              if (!holdListTasks) {
                return { tasks: [{ ...task, title }] };
              }
              return new Promise((resolve) => {
                pendingResolvers.push(() =>
                  resolve({ tasks: [{ ...task, title }] }),
                );
              });
            },
            listLabels: () => ({ labels: [] }),
            listAttachments: () => ({ attachments: [] }),
            listTaskThreads: () => ({ taskThreads: [] }),
            listQuestions: () => ({ questions: [] }),
            listComments: () => ({ comments: [] }),
          }),
        },
      );
      await waitUntil(() => slot.getByText("Flight title A"));
      const baselineCalls = listTasksCalls;
      expect(baselineCalls).toBeGreaterThan(0);

      const refresh = slot.getByRole("button", {
        name: "Refresh tasks",
      }) as HTMLButtonElement;
      expect(refresh.getAttribute("aria-busy")).not.toBe("true");
      expect(refresh.disabled).toBe(false);

      holdListTasks = true;
      title = "Flight title B";
      fireEvent.click(refresh);
      await waitUntil(() => expect(listTasksCalls).toBeGreaterThan(baselineCalls));
      expect(refresh.disabled).toBe(true);
      expect(refresh.getAttribute("aria-busy")).toBe("true");

      const callsWhilePending = listTasksCalls;
      fireEvent.click(refresh);
      fireEvent.click(refresh);
      refresh.focus();
      fireEvent.click(refresh);
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      expect(listTasksCalls).toBe(callsWhilePending);

      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      expect(refresh.disabled).toBe(true);
      expect(listTasksCalls).toBe(callsWhilePending);

      releaseAllPending();
      await waitUntil(() => slot.getByText("Flight title B"));
      await waitUntil(() => {
        expect(
          (
            slot.getByRole("button", {
              name: "Refresh tasks",
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false);
      });

      title = "Flight title C";
      fireEvent.click(slot.getByRole("button", { name: "Refresh tasks" }));
      await waitUntil(() =>
        expect(listTasksCalls).toBeGreaterThan(callsWhilePending),
      );
      releaseAllPending();
      await waitUntil(() => slot.getByText("Flight title C"));
      await waitUntil(() => {
        const button = slot.getByRole("button", {
          name: "Refresh tasks",
        }) as HTMLButtonElement;
        expect(button.disabled).toBe(false);
        expect(button.getAttribute("aria-busy")).not.toBe("true");
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains stale list data when a manual refresh fails, then recovers", async () => {
    let shouldFail = false;
    let title = "Stable title";
    const task = {
      ...pagerTask("TSK-4", "todo", 1),
      title,
      description: "",
      labelIds: [],
    };
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      {
        rpc: seededRpc({
          listTasks: () => {
            if (shouldFail) throw new Error("refresh failed");
            return { tasks: [{ ...task, title }] };
          },
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listQuestions: () => ({ questions: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    await slot.findByText("Stable title");

    shouldFail = true;
    fireEvent.click(slot.getByRole("button", { name: "Refresh tasks" }));
    await waitFor(() => expect(slot.getByText("Stable title")).toBeDefined());
    await waitFor(() => {
      expect(
        (
          slot.getByRole("button", {
            name: "Refresh tasks",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
    });
    expect(slot.getByText("Stable title")).toBeDefined();

    shouldFail = false;
    title = "Recovered after failure";
    fireEvent.click(slot.getByRole("button", { name: "Refresh tasks" }));
    await slot.findByText("Recovered after failure");
  });

  it("resyncs an open task detail after reconnect", async () => {
    let title = "Stale detail title";
    const task = {
      ...pagerTask("TSK-4", "todo", 1),
      title,
      description: "",
      labelIds: [],
    };
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-4" },
      {
        rpc: seededRpc({
          getTaskByKey: () => ({ task: { ...task, title } }),
          listTasks: () => ({ tasks: [{ ...task, title }] }),
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listQuestions: () => ({ questions: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    await slot.findByRole("textbox", { name: "Task title" });
    expect(slot.getByRole("textbox", { name: "Task title" }).textContent).toBe(
      "Stale detail title",
    );

    title = "Recovered detail title";
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    expect(slot.getByRole("textbox", { name: "Task title" }).textContent).toBe(
      "Stale detail title",
    );
    await slot.behavior.setRealtimeConnectionState("connected");
    await waitFor(() =>
      expect(
        slot.getByRole("textbox", { name: "Task title" }).textContent,
      ).toBe("Recovered detail title"),
    );
  });

  describe("last-known snapshot", () => {
    const projectsKey = querySnapshotStorageKey("projects");
    const foldersKey = querySnapshotStorageKey("folders");
    const summaryKey = querySnapshotStorageKey("sidebar-summary");
    const summary = {
      projectId: PROJECT_ID,
      taskCount: 3,
      activeAgentCount: 1,
    };

    it("coalesces snapshot writes and rejects older revisions", () => {
      vi.useFakeTimers();
      writeQuerySnapshot("burst", { value: "first" }, 1);
      writeQuerySnapshot("burst", { value: "latest" }, 2);
      writeQuerySnapshot("burst", { value: "stale" }, 1);
      expect(readQuerySnapshot("burst", z.unknown())).toBeUndefined();
      act(() => vi.advanceTimersByTime(25));
      expect(readQuerySnapshot("burst", z.unknown())).toEqual({ value: "latest" });
      vi.useRealTimers();
    });

    it("cancels pending snapshot writes on reset", () => {
      vi.useFakeTimers();
      writeQuerySnapshot("reset", { value: 1 }, 1);
      resetQuerySnapshotStateForTest();
      act(() => vi.advanceTimersByTime(25));
      expect(readQuerySnapshot("reset", z.unknown())).toBeUndefined();
      vi.useRealTimers();
    });
    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    }

    it("never paints the empty state while projects are unknown", async () => {
      const projects = deferred<{ projects: never[] }>();
      const slot = renderSlot(
        app.navPanels[0]!,
        { subPath: "" },
        {
          rpc: seededRpc({
            listProjects: () => projects.promise,
            sidebarSummary: () => ({ projects: [] }),
          }),
        },
      );
      expect(slot.queryByText("No projects yet")).toBeNull();
      projects.resolve({ projects: [] });
      await slot.findByText("No projects yet");
    });

    it("paints the last-known empty state before listProjects resolves", async () => {
      const seed = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: emptyRpc });
      await seed.findByText(/no projects/i);
      await waitFor(() => expect(readQuerySnapshot("projects", z.unknown())).toEqual([]));
      seed.lifecycle.unmount();
      const projects = deferred<{ projects: never[] }>();
      const slot = renderSlot(
        app.navPanels[0]!,
        { subPath: "" },
        {
          rpc: seededRpc({
            listProjects: () => projects.promise,
            sidebarSummary: () => ({ projects: [] }),
          }),
        },
      );
      expect(slot.getByText(/no projects/i)).toBeTruthy();
    });

    it("paints last-known projects before listProjects resolves and never flashes empty", async () => {
      const seed = renderSlot(navigationRegistration, { subPath: "" }, { rpc: seededRpc() });
      await seed.findByText(project.name);
      await waitFor(() => expect(readQuerySnapshot("projects", z.unknown())).toEqual([project]));
      seed.lifecycle.unmount();
      const projects = deferred<{ projects: (typeof project)[] }>();
      const rpc = seededRpc({ listProjects: () => projects.promise });
      const panel = renderSlot(
        navigationRegistration,
        { subPath: "" },
        { rpc },
      );
      const page = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc });
      expect(within(panel.container).getByText(project.name)).toBeTruthy();
      expect(page.queryByText(/no projects/i)).toBeNull();
      projects.resolve({ projects: [project] });
      await waitFor(() => expect(within(panel.container).getByText(project.name)).toBeTruthy());
      expect(page.queryByText(/no projects/i)).toBeNull();
    });

    it("ignores a malformed snapshot and loads normally", async () => {
      window.localStorage.setItem(projectsKey, "{not json");
      window.localStorage.setItem(
        summaryKey,
        JSON.stringify([{ projectId: 1 }]),
      );
      const slot = renderSlot(
        app.navPanels[0]!,
        { subPath: "" },
        { rpc: emptyRpc },
      );
      expect(slot.queryByText("No projects yet")).toBeNull();
      await slot.findByText("No projects yet");
    });

    it("prunes snapshots written under an older storage version", async () => {
      resetQuerySnapshotStateForTest();
      window.localStorage.setItem(
        "bb-work-board:query-snapshot:v0:projects",
        JSON.stringify([]),
      );
      const slot = renderSlot(
        navigationRegistration,
        { subPath: "" },
        { rpc: seededRpc() },
      );
      await slot.findByText(project.name);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(
        window.localStorage.getItem("bb-work-board:query-snapshot:v0:projects"),
      ).toBeNull();
      expect(window.localStorage.getItem(projectsKey)).not.toBeNull();
    });

    it("records the fetched projects and counts for the next mount", async () => {
      const slot = renderSlot(
        navigationRegistration,
        { subPath: "" },
        { rpc: seededRpc() },
      );
      await slot.findByText(project.name);
      await waitFor(() => {
        expect(readQuerySnapshot("projects", z.unknown())).toEqual([project]);
        expect(readQuerySnapshot("folders", z.unknown())).toEqual([folder]);
        expect(readQuerySnapshot("sidebar-summary", z.unknown())).toEqual([summary]);
      });
    });

    it("refreshes the shared projects snapshot after an invalidation", async () => {
      const olderProject = { ...project, name: "Older truth" };
      const newerProject = { ...project, name: "Newer truth" };
      const older = deferred<{ projects: (typeof project)[] }>();
      let calls = 0;
      const rpc = seededRpc({
        listProjects: () => {
          calls += 1;
          return calls === 1 ? older.promise : { projects: [newerProject] };
        },
      });
      renderSlot(navigationRegistration, { subPath: "" }, { rpc });
      const second = renderSlot(
        navigationRegistration,
        { subPath: "" },
        { rpc },
      );
      expect(calls).toBe(1);
      older.resolve({ projects: [olderProject] });
      await second.findByText("Older truth");
      await second.emitRealtime("projects:changed", { projectId: PROJECT_ID });
      await second.findByText("Newer truth");
      await waitFor(() =>
        expect(readQuerySnapshot("projects", z.unknown())).toEqual([newerProject]),
      );
    });

    it.each(["listFolders", "sidebarSummary"])(
      "keeps loaded projects navigable when %s fails",
      async (method) => {
        const slot = renderSlot(
          navigationRegistration,
          { subPath: "all" },
          {
            rpc: seededRpc({
              [method]: () => Promise.reject(new Error("boom")),
            }),
          },
        );
        fireEvent.click(await slot.findByText(project.name));
        expect(slot.navigateCalls).toContainEqual({
          method: "toPluginPanel",
          path: "work-board",
          options: { subPath: PROJECT_ID },
        });
      },
    );
  });

  it("shows the error, not the previous route's rows, when a route change fails", async () => {
    const tasks = [
      {
        ...pagerTask("TSK-4", "todo", 1),
        title: "Scope truth",
        description: "",
        labelIds: [],
      },
    ];
    const rpc = seededRpc({
      listLabels: () => ({ labels: [] }),
      listTasks: (input: { activeOnly?: boolean }) =>
        input.activeOnly === true
          ? Promise.reject(new Error("active fetch failed"))
          : { tasks },
    });
    const Panel = app.navPanels[0]!.component;
    const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc });
    await slot.findByText("Scope truth");

    slot.lifecycle.rerender(<Panel subPath="active" />);
    await slot.findByText(/couldn't load/i);
    expect(slot.queryByText("Scope truth")).toBeNull();
    expect(slot.queryByText(/no agents/i)).toBeNull();
  });

  it("reads the active-only list without task bodies", async () => {
    const inputs: Array<{ activeOnly?: boolean; omitBodies?: boolean }> = [];
    const rpc = seededRpc({
      listLabels: () => ({ labels: [] }),
      listTasks: (input: { activeOnly?: boolean; omitBodies?: boolean }) => { inputs.push(input); return { tasks: [], nextCursor: null }; },
    });
    const slot = renderSlot(app.navPanels[0]!, { subPath: "active" }, { rpc });
    await slot.findByText(/no agents/i);
    const active = inputs.filter((input) => input.activeOnly === true);
    expect(active.length).toBeGreaterThan(0);
    expect(active.every((input) => input.omitBodies === true)).toBe(true);
  });

  it("shows the empty state and opens the New project dialog", async () => {
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "" },
      {
        rpc: emptyRpc,
      },
    );
    await slot.findByText(/no projects/i);
    fireEvent.click(slot.getByRole("button", { name: /New project/ }));
    const dialog = await slot.findByRole("dialog", { name: /new project/i });
    expect(dialog.closest("[data-dialog-scope]")).not.toBeNull();
  });

  it("keeps the new task modal inside the Work Board pane", async () => {
    const slot = renderSlot(tasksRegistration, { subPath: `${PROJECT_ID}?view=list` }, {
      rpc: seededRpc(),
    });
    await slot.findByText("Tasks Plugin");
    fireEvent.keyDown(window, { key: "c" });
    const dialog = await slot.findByRole("dialog");
    expect(dialog.closest("[data-dialog-scope]")).not.toBeNull();
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  });

  it("does not paint another scope's empty state while its own rows load", async () => {
    const tasks = [
      {
        ...pagerTask("TSK-4", "todo", 1),
        title: "Scope truth",
        description: "",
        labelIds: [],
      },
    ];
    let deferAll = false;
    const pendingAll: Array<() => void> = [];
    const rpc = seededRpc({
      listLabels: () => ({ labels: [] }),
      listTasks: (input: { activeOnly?: boolean; statuses?: string[] }) => {
        if (input.activeOnly === true) return { tasks: [] };
        const matching = tasks.filter(
          (task) =>
            input.statuses === undefined ||
            input.statuses.includes(task.status),
        );
        if (!deferAll) return { tasks: matching };
        return new Promise((resolve) => {
          pendingAll.push(() => resolve({ tasks: matching }));
        });
      },
    });
    const Panel = app.navPanels[0]!.component;
    const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc });
    await slot.findByText("Scope truth");

    slot.lifecycle.rerender(<Panel subPath="active" />);
    await slot.findByText(/no agents/i);

    deferAll = true;
    slot.lifecycle.rerender(<Panel subPath="all" />);
    await slot.findByText("Scope truth");
    expect(slot.queryByText(/no tasks/i)).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Refresh tasks" }));
    await waitFor(() => expect(pendingAll.length).toBeGreaterThan(0));
    expect(slot.queryByText(/no tasks/i)).toBeNull();
    expect(slot.getByText("Scope truth")).toBeDefined();
    act(() => {
      for (const release of pendingAll.splice(0)) release();
    });
    await slot.findByText("Scope truth");
  });

  it("renders board and task subPaths without plugin-owned sidebar chrome", async () => {
    const boardSlot = renderSlot(
      app.navPanels[0]!,
      { subPath: `${PROJECT_ID}?view=board` },
      { rpc: seededRpc(), ...panelOptions(nativePanel("tab-kanban")) },
    );
    await boardSlot.findByRole("button", { name: "New Todo task" });
    expect(boardSlot.getByText("Tasks Plugin")).toBeDefined();
    expect(boardSlot.queryByRole("button", { name: /sidebar/i })).toBeNull();
    cleanup();

    const taskSlot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-4" },
      { rpc: seededRpc() },
    );
    await taskSlot.findByText(/Task TSK-4 was not found/);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(taskSlot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "work-board",
      options: { subPath: "all" },
    });
  });

  it("replaces an old task key with its canonical key on the full Tasks page", async () => {
    const slot = renderSlot(
      tasksRegistration,
      { subPath: "task/OLD-4" },
      {
        rpc: seededRpc({
          getTaskByKey: () => ({ task: makeTask({ key: "TSK-4" }) }),
          listLabels: () => ({ labels: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listQuestions: () => ({ questions: [] }),
          listComments: () => ({ comments: [] }),
        }),
      },
    );
    await slot.findByRole("textbox", { name: "Task title" });
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "work-board",
      options: { subPath: "task/TSK-4", replace: true },
    });
  });

  it("renders right-panel navigation and routes through the plugin panel", async () => {
    const slot = renderSlot(
      navigationRegistration,
      { subPath: "all" },
      {
        rpc: seededRpc(),
      },
    );
    await slot.findByText("Tasks Plugin");
    expect(slot.getByRole("button", { name: /^All tasks/ })).toBeDefined();
    expect(slot.getByRole("button", { name: "Manage" })).toBeDefined();

    fireEvent.click(slot.getByTitle("Tasks Plugin"));
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "work-board",
      options: { subPath: PROJECT_ID },
    });
  });

  it("does not mount New project queries until the dialog opens", async () => {
    let bbProjectCalls = 0;
    const slot = renderSlot(
      navigationRegistration,
      { subPath: "all" },
      {
        rpc: seededRpc({
          listBbProjects: () => {
            bbProjectCalls += 1;
            return { bbProjects: [] };
          },
        }),
      },
    );
    await slot.findByRole("button", { name: "New project" });
    expect(bbProjectCalls).toBe(0);

    fireEvent.click(slot.getByRole("button", { name: "New project" }));

    await slot.findByRole("dialog", { name: /new project/i });
    expect(bbProjectCalls).toBeGreaterThan(0);
  });

  it("routes 'manage' to the manage panel from right-panel navigation", async () => {
    const panel = renderSlot(
      navigationRegistration,
      { subPath: "all" },
      {
        rpc: seededRpc(),
      },
    );
    await panel.findByRole("button", { name: "Manage" });
    fireEvent.click(panel.getByRole("button", { name: "Manage" }));
    expect(panel.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "work-board",
      options: { subPath: "manage" },
    });
    cleanup();

    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "manage" },
      {
        rpc: seededRpc({ listLabels: () => ({ labels: [] }) }),
      },
    );
    await slot.findByRole("tab", { name: "Labels" });
  });

  it("opens quick-create on bare 'c' but not from editable targets or dialogs", async () => {
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "all" },
      {
        rpc: seededRpc(),
      },
    );
    await slot.findByText("All tasks");
    fireEvent.keyDown(window, { key: "c" });
    await slot.findByRole("dialog");
    fireEvent.keyDown(window, { key: "c" });
    expect(slot.getAllByRole("dialog")).toHaveLength(1);
  });

  it("marks only new-worktree presets with the worktree hint", async () => {
    const basePreset = {
      id: "01HZZZZZZZZZZZZZZZZZZZZZE1",
      name: "Default env",
      providerId: "claude-code",
      modelId: "claude-sonnet-5",
      reasoningLevel: "medium",
      serviceTier: null,
      permissionMode: "accept-edits",
      environmentKind: "project-default",
      baseBranch: null,
      machineId: null,
      instructions: "",
      builtin: false,
      createdAt: "2026-07-15T00:00:00.000Z",
    };
    const slot = renderSlot(
      navigationRegistration,
      { subPath: "all" },
      {
        rpc: seededRpc({
          listPresets: () => ({
            presets: [
              basePreset,
              {
                ...basePreset,
                id: "01HZZZZZZZZZZZZZZZZZZZZZE2",
                name: "Worktree env",
                environmentKind: "new-worktree",
                baseBranch: "main",
              },
            ],
          }),
        }),
      },
    );
    await slot.findByText("Worktree env");
    expect(slot.getByText("Default env")).toBeDefined();
    expect(slot.getAllByLabelText("Spawns a new worktree")).toHaveLength(1);
  });

  it("refetches sidebar data when invalidation channels fire", async () => {
    let projectCalls = 0;
    const slot = renderSlot(
      navigationRegistration,
      { subPath: "all" },
      {
        rpc: seededRpc({
          listProjects: () => {
            projectCalls += 1;
            return { projects: [project] };
          },
        }),
      },
    );
    await slot.findByText("Tasks Plugin");
    const before = projectCalls;
    await slot.emitRealtime("projects:changed", { projectId: null });
    await waitFor(() => expect(projectCalls).toBeGreaterThan(before));
    const settled = projectCalls;
    await slot.emitRealtime("comments:changed", { taskId: "x" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    expect(projectCalls).toBe(settled);
  });

  it("reloads an open project board on projects:changed but not on a settings-only signal", async () => {
    let listTaskCalls = 0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const slot = renderSlot(
        app.navPanels[0]!,
        { subPath: `${PROJECT_ID}?view=board` },
        { rpc: seededRpc({ listLabels: () => ({ labels: [] }), listTasks: () => { listTaskCalls += 1; return { tasks: [] }; } }) },
      );
      const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(400); });
      await settle();
      expect(listTaskCalls).toBeGreaterThan(0);
      const settled = listTaskCalls;
      await slot.emitRealtime("settings:changed", { projectId: PROJECT_ID });
      await settle();
      expect(listTaskCalls).toBe(settled);
      await slot.emitRealtime("projects:changed", { projectId: PROJECT_ID });
      await settle();
      expect(listTaskCalls).toBeGreaterThan(settled);
    } finally {
      vi.useRealTimers();
    }
  });
});


it("opens label management from the main toolbar settings menu", async () => {
  const slot = renderSlot(app.navPanels[0]!, { subPath: PROJECT_ID }, {
    rpc: seededRpc({ listLabels: () => ({ labels: [] }) }),
  });
  fireEvent.keyDown(await slot.findByRole("button", { name: "Work Board settings" }), { key: "ArrowDown" });
  const settings = await slot.findByRole("menuitem", { name: "Plugin settings" });
  expect(settings.getAttribute("href")).toBe("/settings/plugins/work-board");
  fireEvent.click(slot.getByRole("menuitem", { name: "Manage labels and presets" }));
  expect(slot.navigateCalls).toContainEqual({
    method: "toPluginPanel", path: "work-board", options: { subPath: "manage" },
  });
  slot.lifecycle.rerender(<tasksRegistration.component subPath="manage" />);
  await slot.findByRole("tab", { name: "Labels" });
  expect(slot.getByRole("tab", { name: "Labels" }).getAttribute("data-state")).toBe("active");
  expect(await slot.findByText("No labels yet.")).toBeTruthy();
});

describe("resuming the panel", () => {
  it("reopens the last viewed task when the panel is opened at its root", async () => {
    const viewed = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-4" }, { rpc: seededRpc({ listLabels: () => ({ labels: [] }) }) });
    await waitFor(() => expect(loadLastRoute()).toBe("task/TSK-4"));
    viewed.lifecycle.unmount();

    const reopened = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: seededRpc({ listLabels: () => ({ labels: [] }) }) });
    await waitFor(() => expect(reopened.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "work-board",
      options: { subPath: "task/TSK-4", replace: true },
    }));
  });

  it("uses the default screen when the remembered project no longer exists", async () => {
    storeLastRoute("01HZZZZZZZZZZZZZZZZZZZGONE");
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: seededRpc({ listLabels: () => ({ labels: [] }) }) });
    await waitFor(() => expect(slot.navigateCalls.some((call) => call.method === "toPluginPanel")).toBe(true));
    expect(slot.navigateCalls).not.toContainEqual(expect.objectContaining({ options: expect.objectContaining({ subPath: expect.stringContaining("GONE") }) }));
  });
});
it.each([false, true])("places the queue after the manager in both board headers (has entries: %s)", async (hasEntries) => {
  const queues = hasEntries ? [{ projectId: PROJECT_ID, threadId: "thr_example", entries: [{ taskId: "task_example", key: "EXA-1", title: "Example", status: "todo", position: 1 }] }] : [];
  const rpc = seededRpc({ getAttentionSettings: () => ({ manager: null, linkedBbProjectId: null }), queueList: () => ({ queues }) });
  for (const registration of [tasksRegistration, { component: navTab(app, "kanban").component }]) {
    const slot = renderSlot(registration, { subPath: PROJECT_ID }, { rpc, sdk: { threads: { list: async () => [] } } });
    const queue = await slot.findByRole("button", { name: hasEntries ? "Queue: current EXA-1 Example" : "Queue: empty" });
    const header = queue.closest("header")!;
    const manager = await within(header).findByText("Manager");
    expect(manager.compareDocumentPosition(queue) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    slot.lifecycle.unmount();
  }
});
