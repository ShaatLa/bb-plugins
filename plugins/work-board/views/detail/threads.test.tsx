// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { makeTask, rpcInput, taskTab } from "../../test-fixtures.js";
import { storeDefaultThread } from "./thread-preference.js";
import { PR_FOCUS_STALE_MS } from "./index.js";
import { stubDetailWidth } from "./test-width.js";

if (!window.matchMedia) {
  window.matchMedia = (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
}

const app = await loadPluginApp(() => import("../../app"));

stubDetailWidth(1000);
afterEach(() => { cleanup(); vi.useRealTimers(); });

const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const waitUntil = async <T,>(check: () => T, maxMs = 8_000): Promise<T> => {
  let lastError: unknown;
  for (let elapsed = 0; elapsed <= maxMs; elapsed += 50) {
    try { return check(); } catch (error) { lastError = error; }
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
  }
  throw lastError;
};

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const TASK_ID = "01HZZZZZZZZZZZZZZZZZZZZZT5";
const THREAD_ROW_ID = "01HZZZZZZZZZZZZZZZZZZZZZR1";
const OFFLINE_ROW_ID = "01HZZZZZZZZZZZZZZZZZZZZZR2";

const task = makeTask({
  id: TASK_ID,
  projectId: PROJECT_ID,
  number: 5,
  key: "TSK-5",
  title: "Ship the PR pill",
  position: 1,
});

describe("existing thread dispatch", () => {
  it("works without presets and dispatches the selected running thread", async () => {
    const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, {
      rpc: detailRpc({ listTaskThreads: () => ({ taskThreads: [] }), delegateToThread: () => ({ threadId: "thr_running" }) }),
      sdk: { threads: { list: async () => [{
        ...makeThreadResponse({ id: "thr_running", title: "Current work", status: "active", projectId: "proj_test" }),
        activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activeGoalCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 },
        environmentBranchName: null, environmentHostId: null, environmentIsWorktree: null,
        environmentName: null, environmentPath: null, environmentProviderId: null,
        environmentWorkspaceDisplayKind: "other", hasPendingInteraction: false,
        runtime: { displayStatus: "active" }, pinSortKey: null, queuedWork: "none",
      }] } },
    });
    fireEvent.click((await slot.findAllByRole("button", { name: "Send to thread…" }))[0]!);
    fireEvent.click(await slot.findByRole("checkbox", { name: "Use this thread by default" }));
    fireEvent.click(await slot.findByRole("button", { name: /Current work/ }));
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "delegateToThread", input: { taskId: TASK_ID, threadId: "thr_running" } }));
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    const savedButtons = await slot.findAllByRole("button", { name: "Send task to Current work" });
    expect(savedButtons).toHaveLength(1);
    fireEvent.click(savedButtons[0]!);
    await waitFor(() => expect(slot.rpcCalls.filter(({ method }) => method === "delegateToThread")).toHaveLength(2));
    expect(slot.queryByRole("dialog")).toBeNull();
  });

  it("keeps the picker open and displays a failed send", async () => {
    const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, {
      rpc: detailRpc({ listTaskThreads: () => ({ taskThreads: [] }), delegateToThread: () => { throw new Error("Thread unavailable"); } }),
      sdk: { threads: { list: async () => [] } },
    });
    fireEvent.click((await slot.findAllByRole("button", { name: "Send to thread…" }))[0]!);
    fireEvent.click(await slot.findByRole("checkbox", { name: "Use this thread by default" }));
    fireEvent.change(await slot.findByRole("textbox", { name: "Filter loaded threads or enter a thread ID" }), { target: { value: "thr_running" } });
    fireEvent.click(await slot.findByRole("button", { name: "Send to thr_running" }));
    expect((await slot.findByRole("alert")).textContent).toContain("Thread unavailable");
    expect(slot.queryByRole("dialog")).not.toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Close" }));
    expect(slot.queryByRole("button", { name: "Send task to Existing thread" })).toBeNull();
  });

  it("scopes the default to the task project and restores it after reopening", async () => {
    storeDefaultThread(PROJECT_ID, { id: "thr_saved", title: "Project worker" });
    const other = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, {
      rpc: detailRpc({ listTaskThreads: () => ({ taskThreads: [] }), getTaskByKey: () => ({ task: { ...task, projectId: "01HZZZZZZZZZZZZZZZZZZZZZP2" } }) }),
    });
    await other.findAllByRole("button", { name: "Send to thread…" });
    expect(other.queryByRole("button", { name: "Send task to Project worker" })).toBeNull();
    other.lifecycle.unmount();
    const reopened = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, { rpc: detailRpc({ listTaskThreads: () => ({ taskThreads: [] }) }), sdk: { threads: { list: async () => [] } } });
    expect(await reopened.findAllByRole("button", { name: "Send task to Project worker" })).toHaveLength(1);
    fireEvent.click(reopened.getAllByRole("button", { name: "Choose another thread" })[0]!);
    await reopened.findByRole("dialog");
    fireEvent.click(reopened.getByRole("button", { name: "Clear default thread" }));
    expect(reopened.getByRole("checkbox", { name: "Use this thread by default" }).getAttribute("aria-checked")).toBe("false");
    fireEvent.click(reopened.getByRole("button", { name: "Close" }));
    expect(reopened.getAllByRole("button", { name: "Send to thread…" })).toHaveLength(1);
    expect(reopened.rpcCalls.filter(({ method }) => method === "delegateToThread")).toHaveLength(0);
  });
});

it.each(["working", "idle", "failed"])("opens an attached %s thread and hides new-session dispatch until detachment", async (liveStatus) => {
  storeDefaultThread(PROJECT_ID, { id: "thr_other", title: "Other default" });
  let attached = true;
  const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, {
    rpc: detailRpc({
      listPresets: () => ({ presets: [{ id: "01HZZZZZZZZZZZZZZZZZZZZZE1", name: "New worker", providerId: "claude-code", modelId: "claude-sonnet-5", reasoningLevel: "medium", serviceTier: null, permissionMode: "accept-edits", environmentKind: "new-worktree", baseBranch: "main", machineId: null, instructions: "", builtin: false, createdAt: "2026-07-15T00:00:00.000Z" }] }),
      listTaskThreads: () => ({ taskThreads: attached ? [{ ...taskThreadRow(THREAD_ROW_ID, "thr_worker000", "Worker"), liveStatus }] : [] }),
    }),
  });
  const buttons = await slot.findAllByRole("button", { name: "Open thread Worker" });
  expect(buttons).toHaveLength(1);
  expect(slot.queryByRole("button", { name: "New worker" })).toBeNull();
  expect(slot.queryByRole("button", { name: "Choose dispatch preset" })).toBeNull();
  fireEvent.click(buttons[0]!);
  expect(slot.navigateCalls).toEqual([{ method: "toThread", threadId: "thr_worker000" }]);
  expect(slot.rpcCalls.filter(({ method }) => method === "delegateToThread")).toHaveLength(0);
  attached = false;
  await slot.behavior.emitRealtime("threads:changed", { taskId: TASK_ID });
  await slot.findAllByRole("button", { name: "Send task to Other default" });
  expect(slot.queryByRole("button", { name: "Open thread Worker" })).toBeNull();
  expect(await slot.findAllByRole("button", { name: "New worker" })).toHaveLength(1);
  expect(slot.getAllByRole("button", { name: "Choose dispatch preset" })).toHaveLength(1);
  attached = true;
  await slot.behavior.emitRealtime("threads:changed", { taskId: TASK_ID });
  await slot.findAllByRole("button", { name: "Open thread Worker" });
  expect(slot.queryByRole("button", { name: "New worker" })).toBeNull();
});

function taskThreadRow(id: string, threadId: string, title: string) {
  return {
    id,
    taskId: TASK_ID,
    threadId,
    presetName: "Attached",
    title,
    liveStatus: "working",
    attachedAt: "2026-07-15T00:00:00.000Z",
    updatedAt: "2026-07-15T00:00:00.000Z",
  };
}

it("shows a failed thread card clearly in the task detail", async () => {
  const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, { rpc: detailRpc({ listTaskThreads: () => ({ taskThreads: [
    { ...taskThreadRow(THREAD_ROW_ID, "thr_broken", "Broken worker"), liveStatus: "failed" },
  ] }) }) });
  await slot.findByRole("button", { name: "Open thread Broken worker" });
  const card = document.querySelector('[data-thread-status="failed"]')!;
  expect(card.textContent).toContain("Failed");
  expect(card.querySelector('[title^="Failed "]')).toBeTruthy(); // the time of the last status change, beside the visible Failed text
});

it.each(["main", "side"])("opens named active workers from the %s properties rail", async (surface) => {
  const options = { rpc: detailRpc({ listTaskThreads: () => ({ taskThreads: [
    taskThreadRow(THREAD_ROW_ID, "thr_review", "Correctness review"),
    taskThreadRow(OFFLINE_ROW_ID, "thr_qa", "QA verification"),
  ] }) }) };
  const slot = surface === "main"
    ? renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, options)
    : renderSlot(taskTab(app), { threadId: "thr_parent", environment: null }, { ...options, experimental_fixedTabTarget: { tabId: "task", target: { taskKey: "TSK-5" } } });
  const rail = await slot.findByRole("complementary", { name: "Task details" });
  await within(rail).findByRole("button", { name: "Open thread Correctness review" });
  const rows = Array.from(rail.querySelectorAll("[data-thread-status]"));
  expect(rows).toHaveLength(2);
  expect(rows.map((row) => row.querySelector("button")?.textContent)).toEqual(["Correctness review", "QA verification"]);
  for (const row of rows) expect(row.textContent).toMatch(/Working.*Attached.+/);
  fireEvent.click(await within(rail).findByRole("button", { name: "Open thread Correctness review" }));
  fireEvent.click(within(rail).getByRole("button", { name: "Open thread QA verification" }));
  expect(slot.navigateCalls).toEqual([
    { method: "toThread", threadId: "thr_review" },
    { method: "toThread", threadId: "thr_qa" },
  ]);
  expect(slot.queryByText("Attached working")).toBeNull();
});

function detailRpc(overrides: Record<string, unknown> = {}) {
  return {
    "config.get": (input: unknown) => ({ projectId: rpcInput(input).projectId, values: { dodEnabled: "off" } }),
    dodShow: () => ({ dod: null }),
    listTaskDependencies: () => ({ blockedBy: [], blocks: [] }),
    listProjects: () => ({
      projects: [
        {
          id: PROJECT_ID,
          name: "Tasks Plugin",
          prefix: "TSK",
          nextTaskNumber: 6,
          color: "blue",
          folderId: null,
          linkedBbProjectId: null,
          planning: "optional",
          createdAt: "2026-07-15T00:00:00.000Z",
        },
      ],
    }),
    listFolders: () => ({ folders: [] }),
    listPresets: () => ({ presets: [] }),
    sidebarSummary: () => ({ projects: [] }),
    getTaskByKey: () => ({ task }),
    listTasks: (input: unknown) =>
      input !== null && rpcInput(input).parentTaskId
        ? { tasks: [] }
        : { tasks: [task] },
    listLabels: () => ({ labels: [] }),
    listAttachments: () => ({ attachments: [] }),
    listTaskThreads: () => ({
      taskThreads: [taskThreadRow(THREAD_ROW_ID, "thr_worker000", "Worker")],
    }),
    listTaskPullRequests: () => ({
      pullRequests: [],
      unavailableThreadIds: [],
    }),
    listQuestions: () => ({ questions: [] }),
    listComments: () => ({ comments: [] }),
    listBbProjects: () => ({ bbProjects: [] }),
    listTaskCardMeta: () => ({ metadata: [] }),
    ...overrides,
  };
}

describe("task detail pull request pills", () => {
  it("links a thread's pull request as a keyboard-reachable anchor", async () => {
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-5" },
      {
        openUrl: () => true,
        rpc: detailRpc({
          listTaskPullRequests: () => ({
            pullRequests: [
              {
                url: "https://github.com/acme/bb/pull/12",
                number: 12,
                title: "Ship the PR pill",
                state: "merged",
                updatedAt: "2026-07-16T10:00:00.000Z",
                threadIds: ["thr_worker000"],
              },
            ],
            unavailableThreadIds: [],
          }),
        }),
      },
    );

    const link = (await slot.findByRole("link", {
      name: "Pull request #12: Ship the PR pill (Merged)",
    })) as HTMLAnchorElement;
    expect(link.href).toBe("https://github.com/acme/bb/pull/12");
    expect(link.hasAttribute("target")).toBe(false);
    expect(link.textContent).toContain("#12");
    fireEvent.click(link);
    expect(slot.navigateCalls).toContainEqual({ method: "openUrl", url: "https://github.com/acme/bb/pull/12" });
  });

  it("marks threads whose PR lookup failed and stays quiet otherwise", async () => {
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-5" },
      {
        rpc: detailRpc({
          listTaskThreads: () => ({
            taskThreads: [
              taskThreadRow(THREAD_ROW_ID, "thr_worker000", "Worker"),
              taskThreadRow(OFFLINE_ROW_ID, "thr_offline00", "Offline worker"),
            ],
          }),
          listTaskPullRequests: () => ({
            pullRequests: [],
            unavailableThreadIds: ["thr_offline00"],
          }),
        }),
      },
    );

    await slot.findByRole("button", { name: "Open thread Offline worker" });
    // The label comes from the PR lookup that follows the thread list.
    await waitFor(() => expect(slot.getAllByText("PR unavailable")).toHaveLength(1));
    const worker = slot.getByRole("button", { name: "Open thread Worker" }).closest("[data-thread-status]")!;
    const offline = slot.getByRole("button", { name: "Open thread Offline worker" }).closest("[data-thread-status]")!;
    expect(within(worker as HTMLElement).queryByText("PR unavailable")).toBeNull();
    expect(within(worker as HTMLElement).queryByRole("link")).toBeNull();
    expect(within(offline as HTMLElement).getByText("PR unavailable")).toBeTruthy();
    expect(slot.queryAllByRole("link").filter((link) => link.getAttribute("href")?.startsWith("https://github.com/"))).toHaveLength(0);
  });

  it("revalidates PR state on window focus without a task-thread mutation", async () => {
    const basePullRequest = {
      url: "https://github.com/acme/bb/pull/12",
      number: 12,
      title: "Ship the PR pill",
      updatedAt: "2026-07-16T10:00:00.000Z",
      threadIds: ["thr_worker000"],
    };
    let lookupCount = 0;
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-5" },
      {
        rpc: detailRpc({
          listTaskPullRequests: () => {
            lookupCount += 1;
            return {
              pullRequests: [
                {
                  ...basePullRequest,
                  state: lookupCount === 1 ? "open" : "merged",
                },
              ],
              unavailableThreadIds: [],
            };
          },
        }),
      },
    );

    await slot.findByRole("link", {
      name: "Pull request #12: Ship the PR pill (Open)",
    });

    // A focus right after the lookup is coalesced; one after the freshness window revalidates.
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + PR_FOCUS_STALE_MS + 1);
    window.dispatchEvent(new Event("focus"));

    await waitFor(() => {
      expect(
        slot.getByRole("link", {
          name: "Pull request #12: Ship the PR pill (Merged)",
        }),
      ).toBeTruthy();
    });
    vi.restoreAllMocks();
  });

  it("coalesces a burst of focus events behind one stale revalidation", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let lookups = 0;
    const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, {
      rpc: detailRpc({ listTaskPullRequests: () => { lookups += 1; return { pullRequests: [], unavailableThreadIds: [] }; } }),
    });
    await waitUntil(() => expect(lookups).toBe(1));
    // Inside the window after mount: no lookups.
    for (let i = 0; i < 3; i++) window.dispatchEvent(new Event("focus"));
    await tick(100);
    expect(lookups).toBe(1);
    // Stale focus: one lookup, resolved at once; the following burst inside 15 s adds nothing.
    const realNow = Date.now.bind(Date);
    let skew = PR_FOCUS_STALE_MS + 1;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    window.dispatchEvent(new Event("focus"));
    await waitUntil(() => expect(lookups).toBe(2));
    for (let i = 0; i < 3; i++) window.dispatchEvent(new Event("focus"));
    await tick(100);
    expect(lookups).toBe(2);
    // Another full window later it revalidates again.
    skew += PR_FOCUS_STALE_MS + 1;
    window.dispatchEvent(new Event("focus"));
    await waitUntil(() => expect(lookups).toBe(3));
    vi.restoreAllMocks();
    void slot;
  });

  it("does not look up pull requests for a task without attached threads, on mount or focus", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let lookups = 0;
    const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, {
      rpc: detailRpc({
        listTaskThreads: () => ({ taskThreads: [] }),
        listTaskPullRequests: () => { lookups += 1; return { pullRequests: [], unavailableThreadIds: [] }; },
      }),
    });
    await waitUntil(() => slot.getByRole("textbox", { name: "Task title" }));
    window.dispatchEvent(new Event("focus"));
    await tick(150);
    expect(lookups).toBe(0);
  });

  it("does not look up pull requests when the last thread is detached", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let detached = false;
    let lookups = 0;
    const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, {
      rpc: detailRpc({
        // The reloaded thread list is slow, so the realtime event lands while the old attachment is still shown.
        listTaskThreads: async () => {
          if (detached) await new Promise((resolve) => setTimeout(resolve, 300));
          return { taskThreads: detached ? [] : [taskThreadRow(THREAD_ROW_ID, "thr_worker000", "Worker")] };
        },
        listTaskPullRequests: () => { lookups += 1; return { pullRequests: [], unavailableThreadIds: [] }; },
      }),
    });
    await waitUntil(() => slot.getByRole("button", { name: "Open thread Worker" }));
    await waitUntil(() => expect(lookups).toBe(1));
    // The thread leaves the card the way an agent's `detach` does: the list changes and a realtime event follows.
    detached = true;
    await slot.behavior.emitRealtime("threads:changed", { taskId: TASK_ID });
    await waitUntil(() => expect(slot.queryByRole("button", { name: "Open thread Worker" })).toBeNull());
    await tick(200);
    expect(lookups).toBe(1);
  });

  it("attaching the first thread costs one pull-request lookup, not one per thread-list phase", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let attached = false;
    let lookups = 0;
    const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, {
      rpc: detailRpc({
        listTaskThreads: async (input: unknown) => {
          // The cached list is instant; the reconciled one arrives 200 ms later.
          if (attached && rpcInput(input).reconcile !== false) await new Promise((resolve) => setTimeout(resolve, 200));
          return { taskThreads: attached ? [taskThreadRow(THREAD_ROW_ID, "thr_worker000", "Worker")] : [] };
        },
        listTaskPullRequests: () => { lookups += 1; return { pullRequests: [], unavailableThreadIds: [] }; },
      }),
    });
    await waitUntil(() => slot.getByRole("textbox", { name: "Task title" }));
    await tick(100);
    expect(lookups).toBe(0);
    attached = true;
    await slot.behavior.emitRealtime("threads:changed", { taskId: TASK_ID });
    await waitUntil(() => expect(lookups).toBe(1));
    await tick(450);
    expect(lookups).toBe(1);
  });

  it("one global Refresh tasks click costs one pull-request lookup on a task with a thread", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let slow = false;
    let lookups = 0;
    const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, {
      rpc: detailRpc({
        listTaskThreads: async (input: unknown) => {
          if (slow && rpcInput(input).reconcile !== false) await new Promise((resolve) => setTimeout(resolve, 200));
          return { taskThreads: [taskThreadRow(THREAD_ROW_ID, "thr_worker000", "Worker")] };
        },
        listTaskPullRequests: () => { lookups += 1; return { pullRequests: [], unavailableThreadIds: [] }; },
      }),
    });
    await waitUntil(() => expect(lookups).toBe(1));
    await tick(100);
    slow = true;
    fireEvent.click(await waitUntil(() => slot.getByRole("button", { name: "Refresh tasks" })));
    await waitUntil(() => expect(lookups).toBe(2));
    await tick(450);
    expect(lookups).toBe(2);
  });

  it("one Refresh tasks click costs one lookup even while an older thread read is pending", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let holds: Promise<void>[] = [];
    let calls = 0;
    const gates: (() => void)[] = [];
    let lookups = 0;
    const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, {
      rpc: detailRpc({
        listTaskThreads: async (input: unknown) => {
          if (holds.length > 0 && rpcInput(input).reconcile === false) await holds[calls++];
          return { taskThreads: [taskThreadRow(THREAD_ROW_ID, "thr_worker000", "Worker")] };
        },
        listTaskPullRequests: () => { lookups += 1; return { pullRequests: [], unavailableThreadIds: [] }; },
      }),
    });
    await waitUntil(() => expect(lookups).toBe(1));
    await tick(100);
    holds = [0, 1].map(() => new Promise<void>((resolve) => { gates.push(resolve); }));
    // An older thread read (event-driven) is pending when the global refresh starts its own read.
    await slot.behavior.emitRealtime("threads:changed", { taskId: TASK_ID });
    await waitUntil(() => expect(calls).toBe(1));
    fireEvent.click(await waitUntil(() => slot.getByRole("button", { name: "Refresh tasks" })));
    await waitUntil(() => expect(calls).toBe(2));
    gates[0]!();
    await tick(50);
    gates[1]!();
    await waitUntil(() => expect(lookups).toBe(2));
    await tick(300);
    expect(lookups).toBe(2);
  });

  it("a thread reload that finishes after the view is closed starts no pull-request lookup", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let hold: Promise<void> | null = null;
    let release!: () => void;
    let lookups = 0;
    const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, {
      rpc: detailRpc({
        listTaskThreads: async (input: unknown) => {
          if (hold && rpcInput(input).reconcile !== false) await hold;
          return { taskThreads: [taskThreadRow(THREAD_ROW_ID, "thr_worker000", "Worker")] };
        },
        listTaskPullRequests: () => { lookups += 1; return { pullRequests: [], unavailableThreadIds: [] }; },
      }),
    });
    await waitUntil(() => expect(lookups).toBe(1));
    hold = new Promise<void>((resolve) => { release = resolve; });
    await slot.behavior.emitRealtime("threads:changed", { taskId: TASK_ID });
    await tick(150);
    slot.unmount();
    release();
    await tick(150);
    expect(lookups).toBe(1);
  });

  it("refreshes pull requests after a thread event once the thread list has reloaded", async () => {
    let lookups = 0;
    const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, {
      rpc: detailRpc({ listTaskPullRequests: () => { lookups += 1; return { pullRequests: [], unavailableThreadIds: [] }; } }),
    });
    await waitFor(() => expect(lookups).toBe(1));
    await slot.behavior.emitRealtime("threads:changed", { taskId: TASK_ID });
    await waitFor(() => expect(lookups).toBe(2));
  });

  it("does not start a stale-focus lookup while any earlier lookup is still pending", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let detached = false;
    const pending: (() => void)[] = [];
    const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, {
      rpc: detailRpc({
        listTaskThreads: () => ({ taskThreads: [taskThreadRow(THREAD_ROW_ID, "thr_worker000", "Worker"), ...(detached ? [] : [taskThreadRow(OFFLINE_ROW_ID, "thr_offline00", "Offline worker")])] }),
        listTaskPullRequests: () => new Promise((resolve) => { pending.push(() => resolve({ pullRequests: [], unavailableThreadIds: [] })); }),
      }),
    });
    await waitUntil(() => slot.getByRole("button", { name: "Open thread Offline worker" }));
    await waitUntil(() => expect(pending).toHaveLength(1));
    // A realtime event drops the shared RPC flight, so the refresh after one of two threads leaves
    // starts a second lookup while the first is still pending: two overlap.
    await slot.behavior.emitRealtime("projects:changed", {});
    detached = true;
    await slot.behavior.emitRealtime("threads:changed", { taskId: TASK_ID });
    await waitUntil(() => expect(pending).toHaveLength(2));
    pending[0]!();
    await tick(50);
    // Another event clears the shared flight again, so only the outstanding count can hold the focus back.
    await slot.behavior.emitRealtime("projects:changed", {});
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + PR_FOCUS_STALE_MS + 1);
    window.dispatchEvent(new Event("focus"));
    await tick(100);
    expect(pending).toHaveLength(2);
    pending[1]!();
    vi.restoreAllMocks();
  });
});

it("shows an epic's tasks and progress and creates a member without turning it into a sub-task", async () => {
  const epic = { ...task, type: "epic" as const };
  const member = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT6", key: "TSK-6", title: "First epic task", epicId: task.id, status: "done" });
  const remaining = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT7", key: "TSK-7", title: "Second epic task", epicId: task.id });
  const creates: Record<string, unknown>[] = [];
  const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, {
    rpc: detailRpc({
      getTaskByKey: () => ({ task: epic }),
      listTasks: (raw: unknown) => ({ tasks: rpcInput(raw).epicId === epic.id ? [member, remaining] : [], nextCursor: null }),
      createTask: (raw: unknown) => {
        const input = rpcInput(raw);
        creates.push(input);
        return { ok: true, task: makeTask({ ...input, id: "01HZZZZZZZZZZZZZZZZZZZZZT8" }) };
      },
    }),
  });
  await slot.findByRole("heading", { name: "Tasks in this epic" });
  expect(await slot.findByRole("button", { name: "1/2 tasks" })).toBeTruthy();
  expect(await slot.findByRole("button", { name: /First epic task/ })).toBeTruthy();
  fireEvent.click(slot.getByRole("button", { name: "Add task" }));
  await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "config.get", input: { projectId: PROJECT_ID, key: "dodEnabled" } }));
  const input = slot.getByPlaceholderText("Task in TSK-5…");
  fireEvent.change(input, { target: { value: "New member" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(creates).toHaveLength(1));
  expect(creates[0]).toMatchObject({ projectId: PROJECT_ID, title: "New member", epicId: epic.id });
  expect(creates[0]!.parentTaskId).toBeUndefined();
  remaining.status = "done";
  await slot.behavior.emitRealtime("tasks:changed", { taskId: remaining.id, projectId: PROJECT_ID });
  await slot.findByRole("button", { name: "2/2 tasks" });
});

it("retries a failed subtask enrollment read without losing the title", async () => {
  let fails = true;
  const creates: Record<string, unknown>[] = [];
  const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, { rpc: detailRpc({
    "config.get": () => { if (fails) throw new Error("Unavailable"); return { projectId: PROJECT_ID, values: { dodEnabled: "on" } }; },
    createTask: (raw: unknown) => { const input = rpcInput(raw); creates.push(input); return { ok: true, task: makeTask({ title: String(input.title) }) }; },
  }) });
  fireEvent.click(await slot.findByRole("button", { name: "Add sub-task" }));
  const title = slot.getByPlaceholderText("Sub-task of TSK-5…");
  fireEvent.change(title, { target: { value: "Example child" } });
  expect(await slot.findByText(/Could not load Definition of done setting/)).toBeTruthy();
  fireEvent.keyDown(title, { key: "Enter" });
  expect(creates).toHaveLength(0);
  fails = false;
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  fireEvent.change(await slot.findByLabelText("Item 1"), { target: { value: "Verify result" } });
  fireEvent.click(slot.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(creates).toHaveLength(1));
  expect(creates[0]).toMatchObject({ title: "Example child", dodItems: ["Verify result"] });
});

it("keeps an empty subtask composer open when focus moves to retry and checklist controls", async () => {
  let fails = true;
  const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, { rpc: detailRpc({
    "config.get": () => { if (fails) throw new Error("Unavailable"); return { projectId: PROJECT_ID, values: { dodEnabled: "on" } }; },
  }) });
  fireEvent.click(await slot.findByRole("button", { name: "Add sub-task" }));
  const title = slot.getByPlaceholderText("Sub-task of TSK-5…");
  const retry = await slot.findByRole("button", { name: "Retry" });
  fireEvent.blur(title, { relatedTarget: retry });
  fails = false;
  fireEvent.click(retry);
  const item = await slot.findByLabelText("Item 1");
  fireEvent.focus(title);
  fireEvent.blur(title, { relatedTarget: item });
  expect(slot.getByPlaceholderText("Sub-task of TSK-5…")).toBeTruthy();
  fireEvent.change(item, { target: { value: "Review" } });
  expect((item as HTMLInputElement).value).toBe("Review");
});

describe("copying the task link", () => {
  it.each(["main", "side"])(
    "copies a shareable task link from the %s detail view",
    async (surface) => {
      const options = { rpc: detailRpc() };
      const slot =
        surface === "main"
          ? renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, options)
          : renderSlot(taskTab(app), { threadId: "thr_copy", environment: null }, { ...options, experimental_fixedTabTarget: { tabId: "task", target: { taskKey: "TSK-5" } } });
      fireEvent.click(
        await slot.findByRole("button", { name: "Copy task link" }),
      );
      await slot.findByText(/copied/i);
      expect(slot.inspection.experimental_clipboardWrites).toEqual([
        { text: "[TSK-5](/plugins/work-board/work-board/task/TSK-5)" },
      ]);
      expect(
        slot.getByRole("textbox", { name: "Task title" }).textContent,
      ).toBe(task.title);
      expect(slot.rpcCalls.some((call) => call.method === "updateTask")).toBe(
        false,
      );
      const back = slot.getByRole("button", {
        name: surface === "main" ? "Back (Esc)" : "Back to project board",
      });
      const heading = back.closest("header")!;
      expect(heading.getAttribute("aria-label")).toBe("Task heading");
      expect(slot.queryByRole("button", { name: "Share TSK-5 with agent" })).toBeNull();
      expect(slot.getByRole("button", { name: "Copy task link" }).closest("header")).toBe(heading);
      expect(slot.getByText(task.key).compareDocumentPosition(slot.getByRole("button", { name: "Copy task link" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(heading.compareDocumentPosition(slot.getByRole("textbox", { name: "Task title" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(slot.getAllByText(task.key)).toHaveLength(1);
      if (surface === "main") {
        fireEvent.click(back);
        expect(slot.navigateCalls).toContainEqual({
          method: "toPluginPanel",
          path: "work-board",
          options: { subPath: "all" },
        });
      } else {
        expect(
          heading.contains(
            slot.getByRole("button", { name: "Open TSK-5 in Tasks" }),
          ),
        ).toBe(true);
      }
    },
  );

  it("copies a shareable task link while the task title is being edited", async () => {
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-5" },
      { rpc: detailRpc() },
    );
    const title = await slot.findByRole("textbox", { name: "Task title" });
    title.textContent = "Updated task title";
    fireEvent.input(title);
    fireEvent.click(slot.getByRole("button", { name: "Copy task link" }));
    await slot.findByText(/copied/i);
    expect(slot.inspection.experimental_clipboardWrites).toEqual([
      { text: "[TSK-5](/plugins/work-board/work-board/task/TSK-5)" },
    ]);
  });

  it.each(["refused", "failed"])(
    "reports clipboard writes that are %s",
    async (failure) => {
      const slot = renderSlot(
        app.navPanels[0]!,
        { subPath: "task/TSK-5" },
        {
          rpc: detailRpc(),
          experimental_copyToClipboard: async () => {
            if (failure === "failed") throw new Error("Clipboard unavailable");
            return false;
          },
        },
      );
      fireEvent.click(
        await slot.findByRole("button", { name: "Copy task link" }),
      );
      await slot.findByText(/could not copy/i);
      expect(slot.queryByText(/copied/i)).toBeNull();
    },
  );
});

it.each(["main", "side"])("renders an EXA-71-sized card within 2 s while Git and live metadata are blocked (%s)", async (surface) => {
  const pending = new Promise<never>(() => {});
  const comments = Array.from({ length: 80 }, (_, index) => ({
    id: `01HZZZZZZZZZZZZZZZZZZ${String(index).padStart(6, "0")}`,
    taskId: TASK_ID,
    kind: "agent",
    authorName: "Worker",
    presetName: null,
    threadId: "thr_remote",
    threadTitle: null,
    provider: null,
    body: `Activity ${index + 1}: ${"A review of the current implementation. ".repeat(10)}`,
    notifiedCount: 0,
    createdAt: "2026-07-15T00:00:00.000Z",
  }));
  const options = { rpc: detailRpc({
    getTaskByKey: () => ({ task: { ...task, description: "Task details without waiting for Git." } }),
    listTaskThreads: (input: unknown) => rpcInput(input).reconcile === false
      ? { taskThreads: [taskThreadRow(THREAD_ROW_ID, "thr_remote", "Saved worker")] }
      : pending,
    listComments: (input: unknown) => rpcInput(input).resolveMetadata === false ? { comments } : pending,
    listTaskPullRequests: () => pending,
    listPrLinks: () => pending,
  }) };
  // A loose wall-clock budget: the suite runs files in parallel workers sharing the CPU; the blocked RPCs prove nothing waits on them.
  const started = performance.now();
  const slot = surface === "main"
    ? renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, options)
    : renderSlot(taskTab(app), { threadId: "thr_parent", environment: null }, { ...options, experimental_fixedTabTarget: { tabId: "task", target: { taskKey: "TSK-5" } } });
  await slot.findByRole("textbox", { name: "Task title" }, { timeout: 2000 });
  await slot.findAllByRole("button", { name: "Open thread Saved worker" }, { timeout: 2000 });
  await slot.findByText("Showing 20 of 80", {}, { timeout: 2000 });
  expect(performance.now() - started).toBeLessThan(2000);
  const syncButton = slot.getByRole("button", { name: "Sync PRs" });
  expect(syncButton.getAttribute("aria-busy")).toBe("true");
  const activity = slot.getByRole("region", { name: "Activity" });
  expect(activity.querySelectorAll('[contenteditable="true"]')).toHaveLength(1);
  expect(slot.queryByText(comments[0]!.body.trim())).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Show earlier activity" }));
  await slot.findByText("Showing 40 of 80");
  fireEvent.click(slot.getByRole("button", { name: "Show earlier activity" }));
  fireEvent.click(slot.getByRole("button", { name: "Show earlier activity" }));
  await slot.findByText(comments[0]!.body.trim());
});

it.each(["main", "side"])("keeps editors and navigation usable during a background refresh (%s)", async (surface) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let refreshing = false;
  let finishRefresh!: () => void;
  const pending = new Promise<void>((resolve) => { finishRefresh = resolve; });
  let lookupStarted = false;
  const options = { rpc: detailRpc({
    getTaskByKey: async () => {
      if (refreshing) await pending;
      return { task: { ...task, title: refreshing ? "Updated by another worker" : task.title } };
    },
    listTaskPullRequests: async () => {
      if (refreshing) { lookupStarted = true; await pending; }
      return { pullRequests: [], unavailableThreadIds: [] };
    },
    listPrLinks: () => ({ links: [] }),
  }) };
  const slot = surface === "main"
    ? renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, options)
    : renderSlot(taskTab(app), { threadId: "thr_parent", environment: null }, { ...options, experimental_fixedTabTarget: { tabId: "task", target: { taskKey: "TSK-5" } } });
  const title = await waitUntil(() => slot.getByRole("textbox", { name: "Task title" }));
  const activity = slot.getByRole("region", { name: "Activity" });
  const composer = activity.querySelector('[contenteditable="true"]')!;
  title.focus();
  title.textContent = "Unsaved title draft";
  refreshing = true;
  await slot.behavior.emitRealtime("tasks:changed", { taskId: TASK_ID });
  await slot.behavior.emitRealtime("threads:changed", { taskId: TASK_ID });
  const syncButton = slot.getByRole("button", { name: "Sync PRs" });
  // Wait on the pending lookup itself; the PR-link query is idle, so the Sync PRs spinner stays off.
  await waitUntil(() => expect(lookupStarted).toBe(true));
  // Commit the refresh render while the lookup is still pending, then the PR-link spinner must be idle.
  await tick(50);
  expect(syncButton.getAttribute("aria-busy")).toBe("false");
  expect(slot.getByRole("textbox", { name: "Task title" })).toBe(title);
  expect(document.activeElement).toBe(title);
  expect(title.textContent).toBe("Unsaved title draft");
  expect(slot.getByRole("button", { name: "Copy task link" }).hasAttribute("disabled")).toBe(false);
  finishRefresh();
  await waitUntil(() => expect(syncButton.getAttribute("aria-busy")).toBe("false"));
  expect(slot.getByRole("textbox", { name: "Task title" })).toBe(title);
  expect(title.textContent).toBe("Unsaved title draft");
  expect(activity.querySelector('[contenteditable="true"]')).toBe(composer);
});

it.each(["central", "thread"])("groups status, linked sessions and dispatch in the %s task view", async (surface) => {
  const activity = {
    state: "working", workingCount: 1, attachedCount: 1, terminalWarning: true, hasFailure: false,
    diagnostics: { explanation: "An accepted dispatch is executing on this task.", hasWorked: true, complete: true, checkedAt: "2026-11-04T12:00:00.000Z", inactiveSessions: [{ threadId: "thr_old", title: "Archived worker", reason: "archived" }] },
    sessions: [{ threadId: "thr_scoped", title: "Scoped worker", role: "worker", state: "working", diagnostics: { explanation: "Task dispatch matches the current accepted input.", threadStatus: "active", runtimeStatus: "active", turnId: "turn-evidence", requestId: "req-evidence", focusedTaskId: TASK_ID, focusedTaskKey: "TSK-5", queueIds: [], interactionIds: [] } }],
  };
  let current = activity;
  const options = { rpc: detailRpc({ updateTask: (input: unknown) => ({ ok: true, task: { ...task, ...rpcInput(input) } }), listTaskThreads: () => ({ taskThreads: [taskThreadRow(THREAD_ROW_ID, "thr_scoped", "Scoped worker")] }), listTaskCardMeta: () => ({ metadata: [{ taskId: TASK_ID, attachmentCount: 0, taskThreads: [], threadHealth: { failed: [], idle: null }, activity: current }] }) }) };
  const slot = surface === "central"
    ? renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, options)
    : renderSlot(taskTab(app), { threadId: "thr_context", environment: null }, { ...options, experimental_fixedTabTarget: { tabId: "task", target: { taskKey: "TSK-5" } } });
  const regions = await slot.findAllByRole("region", { name: "Task activity status" });
  expect(regions).toHaveLength(1);
  const region = regions[0]!;
  expect(region.closest('aside[aria-label="Task details"]')).toBeTruthy();
  expect(slot.getAllByRole("button", { name: "Change task status" })).toHaveLength(1);
  expect(slot.queryByRole("button", { name: "Backlog" })).toBeNull();
  expect(within(region).getByText("Status")).toBeTruthy();
  expect(within(region).getByText("Activity")).toBeTruthy();
  fireEvent.keyDown(within(region).getByRole("button", { name: "Change task status" }), { key: "ArrowDown" });
  fireEvent.click(await slot.findByRole("menuitem", { name: "Todo" }));
  await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "updateTask", input: { taskId: TASK_ID, status: "todo", reportDodRefusal: true } }));
  expect(region.textContent).toContain("Working");
  expect(within(region).queryByText("Why this status?")).toBeNull();
  expect(region.querySelector("details")).toBeNull();
  expect(region.textContent).not.toContain("turn-evidence");
  expect(region.textContent).not.toContain("req-evidence");
  expect(within(region).queryByText("Sessions")).toBeNull();
  const sessions = slot.getByRole("region", { name: "Sessions" });
  expect(within(sessions).getByText("Sessions")).toBeTruthy();
  expect(region.compareDocumentPosition(sessions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const rail = region.closest("aside")!;
  expect(rail.contains(sessions)).toBe(true);
  expect(within(rail).queryByText("Agents")).toBeNull();
  expect(within(sessions).getByRole("button", { name: "Open thread Scoped worker" })).toBeTruthy();
  expect(slot.queryByText("Agent threads")).toBeNull();
  expect(within(rail).queryByRole("region", { name: "Task dependencies" })).toBeNull();
  const dependencies = slot.getByRole("region", { name: "Task dependencies" });
  const description = slot.container.querySelector('[data-variant] [contenteditable="true"]')!;
  const plan = slot.getByRole("region", { name: "Plan" });
  const currentState = slot.getByRole("region", { name: "Current state" });
  const reaction = slot.getByRole("button", { name: "Add reaction" });
  // Description, then the Plan card, then Current state, then attachment/reaction controls, then Dependencies.
  expect(description.compareDocumentPosition(plan) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(plan.compareDocumentPosition(currentState) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(currentState.compareDocumentPosition(reaction) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(reaction.compareDocumentPosition(dependencies) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(sessions).queryByRole("button", { name: /^Unassign/ })).toBeNull();
  fireEvent.click(within(sessions).getByRole("button", { name: "Open thread Scoped worker" }));
  expect(slot.navigateCalls).toContainEqual({ method: "toThread", threadId: "thr_scoped" });
  current = { ...activity, state: "attached", workingCount: 0, terminalWarning: false, diagnostics: { ...activity.diagnostics, complete: false, explanation: "Session data unavailable." }, sessions: [{ ...activity.sessions[0]!, state: "attached" }] };
  await slot.behavior.emitRealtime("threads:changed", { taskId: TASK_ID });
  await within(region).findAllByText("Assigned");
  expect(within(sessions).getByRole("button", { name: "Open thread Scoped worker" })).toBeTruthy();
});


it("has one chooser button and no chevron without a linked or default thread, and no Assign thread button", async () => {
  const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, {
    rpc: detailRpc({ listTaskThreads: () => ({ taskThreads: [] }) }),
    sdk: { threads: { list: async () => [] } },
  });
  const buttons = await slot.findAllByRole("button", { name: "Send to thread…" });
  expect(buttons).toHaveLength(1);
  expect(slot.queryByRole("button", { name: "Choose another thread" })).toBeNull();
  expect(slot.queryByRole("button", { name: "Assign thread" })).toBeNull();
  fireEvent.click(buttons[0]!);
  await slot.findByRole("dialog", { name: "Send to a thread" });
  expect(slot.getByRole("radio", { name: "Send the task" })).toHaveProperty("checked", true);
});

it("offers a chevron to another thread when a default is remembered, and opens the chooser from it only", async () => {
  storeDefaultThread(PROJECT_ID, { id: "thr_saved", title: "Project worker" });
  const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, {
    rpc: detailRpc({ listTaskThreads: () => ({ taskThreads: [] }), delegateToThread: () => ({ threadId: "thr_saved" }) }),
    sdk: { threads: { list: async () => [] } },
  });
  fireEvent.click((await slot.findAllByRole("button", { name: "Send task to Project worker" }))[0]!);
  await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "delegateToThread", input: { taskId: TASK_ID, threadId: "thr_saved" } }));
  expect(slot.queryByRole("dialog")).toBeNull();
  fireEvent.click(slot.getAllByRole("button", { name: "Choose another thread" })[0]!);
  await slot.findByRole("dialog", { name: "Send to a thread" });
});

it("opens the chooser from the sessions block when a thread is linked", async () => {
  const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, { rpc: detailRpc(), sdk: { threads: { list: async () => [] } } });
  expect(await slot.findAllByRole("button", { name: "Open thread Worker" })).toHaveLength(1);
  fireEvent.click(slot.getByRole("button", { name: "Send to another thread" }));
  await slot.findByRole("dialog", { name: "Send to a thread" });
});

it("assigns responsibility from the chooser without sending a turn or changing task status", async () => {
  const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, {
    rpc: detailRpc({ listTaskThreads: () => ({ taskThreads: [] }), taskThreadsAttach: () => ({ threadId: "thr_manager" }) }),
    sdk: { threads: { list: async () => [] } },
  });
  fireEvent.click((await slot.findAllByRole("button", { name: "Send to thread…" }))[0]!);
  fireEvent.click(await slot.findByRole("radio", { name: "Only assign (no message)" }));
  await slot.findByRole("dialog", { name: "Assign a thread" });
  expect(slot.queryByRole("checkbox", { name: "Use this thread by default" })).toBeNull();
  fireEvent.change(slot.getByRole("textbox", { name: "Filter loaded threads or enter a thread ID" }), { target: { value: "thr_manager" } });
  fireEvent.click(slot.getByRole("button", { name: "Assign to thr_manager" }));
  await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "taskThreadsAttach", input: { taskId: TASK_ID, threadId: "thr_manager" } }));
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  expect(slot.rpcCalls.some(call => ["delegate", "delegateToThread", "updateTask"].includes(call.method))).toBe(false);
});

it("offers no separate id button for a pasted id whose row is already listed", async () => {
  const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, {
    rpc: detailRpc({ listTaskThreads: () => ({ taskThreads: [] }) }),
    sdk: { threads: { list: async () => [{
        ...makeThreadResponse({ id: "thr_example", title: "Example worker", status: "idle" }),
        activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activeGoalCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 },
        environmentBranchName: null, environmentHostId: null, environmentIsWorktree: null,
        environmentName: null, environmentPath: null, environmentProviderId: null,
        environmentWorkspaceDisplayKind: "other", hasPendingInteraction: false,
        runtime: { displayStatus: "active" }, pinSortKey: null, queuedWork: "none",
      }] } },
  });
  fireEvent.click((await slot.findAllByRole("button", { name: "Send to thread…" }))[0]!);
  fireEvent.change(await slot.findByRole("textbox", { name: "Filter loaded threads or enter a thread ID" }), { target: { value: "thr_example" } });
  expect(await slot.findByRole("button", { name: /Example worker/ })).toBeTruthy();
  expect(slot.queryByRole("button", { name: "Send to thr_example" })).toBeNull();
});

describe("the project's manager in the thread chooser", () => {
  const summary = (id: string, title: string) => ({
    ...makeThreadResponse({ id, title, status: "active", projectId: "proj_test" }),
    activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activeGoalCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 },
    environmentBranchName: null, environmentHostId: null, environmentIsWorktree: null,
    environmentName: null, environmentPath: null, environmentProviderId: null,
    environmentWorkspaceDisplayKind: "other" as const, hasPendingInteraction: false,
    runtime: { displayStatus: "active" as const }, pinSortKey: null, queuedWork: "none" as const,
  });
  const open = async (settings: () => unknown, loaded: string[]) => {
    const all = [summary("thr_manager", "Release coordinator"), summary("thr_a", "Alpha worker"), summary("thr_b", "Beta worker")];
    const slot = renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, {
      rpc: detailRpc({ listTaskThreads: () => ({ taskThreads: [] }), getAttentionSettings: settings }),
      sdk: { threads: { list: async (input) => input?.threadIds ? all.filter(({ id }) => input.threadIds!.includes(id)) : loaded.map((id) => all.find((item) => item.id === id)!) } },
    });
    fireEvent.click((await slot.findAllByRole("button", { name: "Send to thread…" }))[0]!);
    const dialog = await slot.findByRole("dialog");
    await within(dialog).findByRole("button", { name: /Alpha worker/ });
    return { slot, dialog, names: () => within(dialog).getAllByRole("button").map((button) => button.textContent).filter((text) => /worker|coordinator/.test(text ?? "")) };
  };

  it("pins the manager first with a badge, once, even when it is in the loaded page", async () => {
    const { dialog, names } = await open(() => ({ manager: "thr_manager" }), ["thr_a", "thr_manager", "thr_b"]);
    await waitFor(() => expect(names()[0]).toBe("Release coordinatorManageractive"));
    expect(names()).toHaveLength(3);
    expect(within(dialog).getAllByText("Manager")).toHaveLength(1);
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Filter loaded threads or enter a thread ID" }), { target: { value: "beta" } });
    expect(names()).toEqual(["Beta workeractive"]);
  });

  it("fetches the manager by id when it is not in the loaded page", async () => {
    const { names } = await open(() => ({ manager: "thr_manager" }), ["thr_a", "thr_b"]);
    await waitFor(() => expect(names()).toEqual(["Release coordinatorManageractive", "Alpha workeractive", "Beta workeractive"]));
  });

  it("pins nothing when no manager is set, and still lists threads when the settings read fails", async () => {
    const unset = await open(() => ({ manager: null }), ["thr_a", "thr_manager"]);
    expect(unset.names()).toEqual(["Alpha workeractive", "Release coordinatoractive"]);
    expect(within(unset.dialog).queryByText("Manager")).toBeNull();
    cleanup();
    const failed = await open(() => { throw new Error("Read failed"); }, ["thr_a", "thr_manager"]);
    expect(failed.names()).toEqual(["Alpha workeractive", "Release coordinatoractive"]);
  });
});

it.each(["full page", "embedded"])("places Definition of done immediately after the description and outside the rail in %s detail", async surface => {
  const options = { rpc: detailRpc({
    getTaskByKey: () => ({ task: { ...task, description: "Example description" } }),
    dodShow: () => ({ dod: { frozen: false, items: [{ id: "item_example", text: "Review result", checked: false }] } }),
  }) };
  const slot = surface === "full page"
    ? renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, options)
    : renderSlot(taskTab(app), { threadId: "thr_context", environment: null }, { ...options, experimental_fixedTabTarget: { tabId: "task", target: { taskKey: "TSK-5" } } });
  const checklist = await slot.findByRole("region", { name: "Definition of done" });
  const editor = slot.container.querySelector('[data-variant="doc"]');
  const rail = slot.getByRole("complementary", { name: "Task details" });
  expect(editor).not.toBeNull();
  expect(editor!.textContent).toContain("Example description");
  expect(editor!.nextElementSibling).toBe(checklist);
  expect(rail.contains(checklist)).toBe(false);
  expect(slot.getAllByRole("region", { name: "Definition of done" })).toHaveLength(1);
});

it('explains a closed workflow status on an unfrozen checklist in the owner detail', async () => {
  const base = detailRpc();
  const existing = (base.listProjects() as { projects: Record<string, unknown>[] }).projects[0]!;
  const slot = renderSlot(app.navPanels[0]!, { subPath: 'task/TSK-5' }, { rpc: detailRpc({
    listProjects: () => ({ projects: [{ ...existing, workflowPolicy: { closedStatuses: ['todo'] } }] }),
    dodShow: () => ({ dod: { frozen: false, items: [{ id: 'one', text: 'Review result', checked: false }] } }),
  }) });
  const checklist = await slot.findByRole('region', { name: 'Definition of done' });
  expect(within(checklist).getByRole('button', { name: 'Closed card: list cannot be edited' })).toBeTruthy();
  expect(within(checklist).queryByRole('button', { name: 'Add item' })).toBeNull();
  expect(within(checklist).queryByRole('button', { name: 'Move Review result' })).toBeNull();
});
