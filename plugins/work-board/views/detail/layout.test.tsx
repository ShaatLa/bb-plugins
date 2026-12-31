// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeTask, rpcInput, taskTab } from "../../test-fixtures.js";
import { stubDetailWidth } from "./test-width.js";

class TestResizeObserver {
  static all = new Set<TestResizeObserver>();
  constructor(private readonly callback: (entries: { contentRect: { width: number } }[]) => void) {
    TestResizeObserver.all.add(this);
  }
  observe() {}
  unobserve() {}
  disconnect() { TestResizeObserver.all.delete(this); }
  static deliver(width: number) {
    act(() => { for (const observer of TestResizeObserver.all) observer.callback([{ contentRect: { width } }]); });
  }
}
globalThis.ResizeObserver = TestResizeObserver as unknown as typeof ResizeObserver;

const app = await loadPluginApp(() => import("../../app"));
const setWidth = stubDetailWidth(640);

beforeEach(() => { window.localStorage.clear(); document.documentElement.style.fontSize = ""; });
afterEach(() => { cleanup(); TestResizeObserver.all.clear(); });

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const task = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT5", projectId: PROJECT_ID, number: 5, key: "TSK-5", title: "Ship the rail", position: 1 });

function render(surface: "main" | "side" = "main", withThread = false, queued = false, queuesPending = false, shown = task, pauses: unknown[] = [], presetName = "Worker") {
  const options = {
    sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_example", title: "Example worker" }), list: async () => [] } },
    rpc: {
      listTaskDependencies: () => ({ blockedBy: [], blocks: [] }),
      listProjects: () => ({ projects: [{ id: PROJECT_ID, name: "Tasks Plugin", prefix: "TSK", nextTaskNumber: 6, color: "blue", folderId: null, linkedBbProjectId: null, planning: "optional", createdAt: "2026-07-15T00:00:00.000Z" }] }),
      listFolders: () => ({ folders: [] }),
      sidebarSummary: () => ({ projects: [] }),
      getTaskByKey: () => ({ task: shown }),
      listTasks: (input: unknown) => (input !== null && rpcInput(input).parentTaskId ? { tasks: [] } : { tasks: [shown] }),
      listLabels: () => ({ labels: [] }),
      listAttachments: () => ({ attachments: [] }),
      listTaskThreads: () => ({ taskThreads: withThread ? [{ id: "row_example", taskId: task.id, threadId: "thr_example", title: "Example worker", presetName, liveStatus: "working", attachedAt: "2026-07-15T00:00:00.000Z", updatedAt: "2026-07-15T00:00:00.000Z" }] : [] }),
      listTaskPullRequests: () => ({ pullRequests: [], unavailableThreadIds: [] }),
      listQuestions: () => ({ questions: [] }),
      listComments: () => ({ comments: [] }),
      listBbProjects: () => ({ bbProjects: [] }),
      listTaskCardMeta: () => ({ metadata: [{ taskId: task.id, taskThreads: [], ...(queued ? { queue: { kind: "executor", threadId: "thr_example", position: 2 } } : {}), ...(pauses.length ? { pauses } : {}) }] }),
      getScheduledStart: () => ({ scheduledStart: null }),
      queueRemove: () => ({}),
      projectQueueList: () => (queuesPending ? new Promise(() => {}) : { entries: [1, 2, 3, 4].map((position) => ({ taskId: position === 2 ? task.id : `other-${position}`, position, threadId: "thr_example" })) }),
    },
  };
  return surface === "main"
    ? renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, options)
    : renderSlot(taskTab(app), { threadId: "thr_context", environment: null }, { ...options, experimental_fixedTabTarget: { tabId: "task", target: { taskKey: "TSK-5" } } });
}

const root = () => document.querySelector<HTMLElement>("[data-wide]")!;
const details = () => document.querySelector('section[aria-label="Details"]');
const rail = () => document.querySelector('aside[aria-label="Task details"]');
const callCount = (slot: ReturnType<typeof render>, method: string) => slot.rpcCalls.filter((call) => call.method === method).length;

describe("task view layout", () => {
  it.each([480, 640])("shows Status and Activity in the status card, and Start as its own section at %ipx", async (width) => {
    setWidth(width);
    const slot = render("main", true, false, false, task, [{ signal: "owner_question", reason: "waiting", until: null, targets: [] }]);
    const activity = await slot.findByRole("region", { name: "Task activity status" });
    expect(within(activity).getByText("Status")).toBeTruthy();
    expect(within(activity).getByText("Activity")).toBeTruthy();
    for (const label of ["Queue", "Start", "Sessions"]) expect(within(activity).queryByText(label)).toBeNull();
    const start = await slot.findByRole("region", { name: "Start" });
    expect(slot.queryByRole("region", { name: "Queue" })).toBeNull();
    expect(within(start).getByRole("button", { name: "Start lead" })).toBeTruthy();
    expect(within(start).getByRole("button", { name: "Add to queue" })).toBeTruthy();
    expect(slot.queryByRole("button", { name: "Send to thread…" })).toBeNull();
    expect(slot.getByRole("button", { name: "Open thread Example worker" })).toBeTruthy();
  });
  it("keeps Sessions with its add icon and one None, before the Start section", async () => {
    const slot = render();
    const sessions = await slot.findByRole("region", { name: "Sessions" });
    expect(within(sessions).getByRole("button", { name: "Send to another thread" }).title).toMatch(/send.*thread/i);
    expect(within(sessions).getAllByText("None")).toHaveLength(1);
    expect(sessions.compareDocumentPosition(await slot.findByRole("region", { name: "Start" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
  it.each(["main", "side"] as const)("orders the status card, Sessions, Start and Paused in the %s view", async (surface) => {
    const slot = render(surface, true, false, false, task, [{ signal: "owner_question", reason: "waiting", until: null, targets: [] }]);
    const paused = await slot.findByRole("region", { name: "Paused" });
    const activity = slot.getByRole("region", { name: "Task activity status" });
    const sessions = slot.getByRole("region", { name: "Sessions" });
    const start = await slot.findByRole("region", { name: "Start" });
    expect(activity.compareDocumentPosition(sessions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(sessions.compareDocumentPosition(start) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(start.compareDocumentPosition(paused) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
  it("truncates a long unbroken session label to one line inside the Sessions card", async () => {
    const slot = render("main", true, false, false, task, [], `Preset${"x".repeat(80)}`);
    const sessions = await slot.findByRole("region", { name: "Sessions" });
    const line = await within(sessions).findByText(/^Preset(x{80})$/);
    expect(line.className).toContain("truncate");
    expect(line.className).toContain("min-w-0");
  });
  it("renders no Start on an archived task, and Sessions has no add and no detach", async () => {
    const slot = render("main", true, false, false, { ...task, archivedAt: "2026-07-16T00:00:00.000Z" });
    const sessions = await slot.findByRole("region", { name: "Sessions" });
    await within(sessions).findByRole("button", { name: "Open thread Example worker" });
    expect(slot.queryByRole("region", { name: "Start" })).toBeNull();
    expect(within(sessions).queryByRole("button", { name: "Send to another thread" })).toBeNull();
    expect(within(sessions).queryByRole("button", { name: /^Unassign/ })).toBeNull();
  });
  it("shows the lead without a place while the queue loads", async () => {
    const slot = render("main", false, true, true);
    const start = await slot.findByRole("region", { name: "Start" });
    await waitFor(() => expect(start.textContent).toContain("Example worker"));
    expect(start.textContent).not.toContain("#2");
    expect(callCount(slot, "projectQueueList")).toBeGreaterThan(0);
  });
  it.each([480, 640])("shows the queue place and the session in the Start section at %ipx", async (width) => {
    setWidth(width);
    const slot = render("main", false, true);
    const start = await slot.findByRole("region", { name: "Start" });
    await waitFor(() => expect(start.textContent).toContain("2 of 4 · Example worker"));
    expect(within(start).getByRole("button", { name: "Example worker" })).toBeTruthy();
    fireEvent.click(within(start).getByRole("button", { name: "Take out of the queue" }));
    await waitFor(() => expect(slot.rpcCalls).toContainEqual(expect.objectContaining({ method: "queueRemove", input: { taskId: task.id, actor: "owner" } })));
  });
  it.each(["main", "side"] as const)("shows the rail beside the content at 640px in the %s view", async (surface) => {
    const slot = render(surface);
    await slot.findByRole("textbox", { name: "Task title" });
    expect(root().dataset.wide).toBe("true");
    expect(details()).toBeNull();
    expect(rail()!.textContent).toContain("Properties");
    expect(rail()!.textContent).toContain("Dispatch target");
    expect(rail()!.querySelector('[aria-label="Task activity status"]')).toBeTruthy();
  });

  it("mounts the right layout from the first commit", async () => {
    const seen: string[] = [];
    const observer = new MutationObserver(() => {
      if (details()) seen.push("details");
      if (rail()) seen.push("rail");
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const slot = render();
    await slot.findByRole("textbox", { name: "Task title" });
    observer.disconnect();
    expect(new Set(seen)).toEqual(new Set(["rail"]));
  });

  it("puts Details after the inline properties and before the description at 480px", async () => {
    setWidth(480);
    const slot = render();
    await slot.findByRole("textbox", { name: "Task title" });
    expect(root().dataset.wide).toBe("false");
    expect(rail()).toBeNull();
    const section = details()!;
    expect(section.textContent).toContain("Dispatch target");
    const labels = document.querySelector('button[aria-label="Edit labels"]')!;
    const description = document.querySelector('[data-variant] [contenteditable="true"]')!;
    expect(labels.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(section.compareDocumentPosition(description) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(slot.getAllByRole("region", { name: "Task activity status" })).toHaveLength(1);
  });

  it.each(["main", "side"] as const)("shows the Sessions section after Activity and before Details in the narrow %s view", async (surface) => {
    setWidth(480);
    const slot = render(surface, true);
    const session = await slot.findByRole("button", { name: "Open thread Example worker" });
    const section = details()!;
    const activity = slot.getByRole("region", { name: "Task activity status" });
    const sessions = slot.getByRole("region", { name: "Sessions" });
    expect(sessions.contains(session)).toBe(true);
    expect(activity.contains(session)).toBe(false);
    expect(section.contains(sessions)).toBe(false);
    expect(activity.compareDocumentPosition(sessions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(sessions.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(section.compareDocumentPosition(document.querySelector('[data-variant] [contenteditable="true"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(slot.queryByText("Agent threads")).toBeNull();
  });

  it.each([480, 640])("runs the cost, claims and pull request queries once at %ipx", async (width) => {
    setWidth(width);
    const slot = render();
    await slot.findByRole("textbox", { name: "Task title" });
    await waitFor(() => expect(callCount(slot, "getTaskCostSpans")).toBeGreaterThan(0));
    for (const method of ["getTaskCostSpans", "listTaskClaims"]) expect(callCount(slot, method)).toBe(1);
    for (const method of ["listTaskPullRequests", "listPrLinks"]) expect(callCount(slot, method)).toBeLessThanOrEqual(1);
  });

  it("remembers a collapsed Details section across cards", async () => {
    setWidth(480);
    const first = render();
    await first.findByRole("textbox", { name: "Task title" });
    const toggle = () => details()!.querySelector("button")!;
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    cleanup();
    const second = render();
    await second.findByRole("textbox", { name: "Task title" });
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });

  const source = { label: "Support · Thread #42", url: "https://example.com/threads/42" };
  it.each([
    ["wide", 640, "Source · Support · Thread #42"],
    ["narrow", 480, "Source · Support · Thread #42"],
  ])("shows the card source as a link that opens it in the %s view", async (_name, width, label) => {
    setWidth(width);
    const slot = render("side", false, false, false, { ...task, source });
    const link = (await slot.findByText(label)).closest("a")!;
    expect(link.getAttribute("href")).toBe(source.url);
    expect(within(link).getByText(source.url)).toBeTruthy();
    if (width === 640) {
      expect(rail()!.contains(link)).toBe(true);
    } else {
      expect(link.compareDocumentPosition(details()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    fireEvent.click(link);
    expect(slot.navigateCalls).toContainEqual(expect.objectContaining({ method: "openUrl", url: source.url }));
  });
  it("shows source notes without a link and opens a source card", async () => {
    setWidth(640);
    const slot = render("side", false, false, false, { ...task, origin: { kind: "session", note: "Found an issue" } });
    const note = await slot.findByText("Found an issue");
    expect(note.closest("a")).toBeNull();
    expect(note.className).toContain("break-words");
    expect(note.className).not.toContain("truncate");
    cleanup();
    const card = render("side", false, false, false, { ...task, origin: { kind: "card", cardId: "source", cardKey: "EXA-1", cardTitle: "Source card" } });
    expect(await card.findByText("Source · Card EXA-1")).toBeTruthy();
    const button = (await card.findByText("Source card")).closest("button")!;
    fireEvent.click(button);
    await card.findByRole("button", { name: "Open EXA-1 in Tasks" });
  });
  it.each([
    [{ kind: "owner", note: "Owner request", url: "https://example.com/request" }, "Source · Owner", "Owner request", true],
    [{ kind: "plugin", note: "example-plugin" }, "Source · example-plugin", null, false],
  ] as const)("shows each source as in the mockup", async (origin, title, note, linked) => {
    setWidth(640);
    const slot = render("side", false, false, false, { ...task, origin });
    const element = await slot.findByText(title);
    expect(Boolean(element.closest("a"))).toBe(linked);
    if (note) expect(slot.getByText(note)).toBeTruthy();
  });
  it.each([480, 640])("shows nothing about a source on a card without one at %ipx", async (width) => {
    setWidth(width);
    const slot = render();
    await slot.findByRole("textbox", { name: "Task title" });
    expect(slot.queryByText(/^Source\b/)).toBeNull();
    expect(document.querySelector('a[href^="https://example.com/"]')).toBeNull();
  });

  it.each([
    ["16px", 575, 576],
    ["20px", 719, 720],
  ])("switches at 36rem for a %s root font size, driven by the observer", async (fontSize, narrow, wide) => {
    document.documentElement.style.fontSize = fontSize;
    setWidth(0);
    const slot = render();
    await slot.findByRole("textbox", { name: "Task title" });
    TestResizeObserver.deliver(narrow);
    expect(root().dataset.wide).toBe("false");
    expect(details()).toBeTruthy();
    expect(rail()).toBeNull();
    TestResizeObserver.deliver(wide);
    expect(root().dataset.wide).toBe("true");
    expect(rail()).toBeTruthy();
    expect(details()).toBeNull();
    TestResizeObserver.deliver(narrow);
    expect(root().dataset.wide).toBe("false");
    expect(details()).toBeTruthy();
    expect(rail()).toBeNull();
  });
});
