import { createElement, type ComponentType } from "react";
import { experimental_useFixedTabTarget } from "@get-bb/plugin-sdk/app";
import { waitFor } from "@testing-library/react";
import { ThreadBoard } from "./views/embed/index.js";
import type { ExperimentalThreadTabProps, PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import type { Task } from "./shared/contract.js";

export function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "01HZZZZZZZZZZZZZZZZZZZZZT1",
    projectId: "01HZZZZZZZZZZZZZZZZZZZZZP1",
    number: 1,
    key: "TSK-1",
    title: "Test task",
    description: "",
    progressNote: null,
    progressKind: null,
    progressUpdatedAt: null,
    progressUpdatedBy: null,
    status: "todo",
    archivedAt: null,
    priority: "none",
    dueDate: null,
    parentTaskId: null,
    type: "task",
    epicId: null,
    position: 0,
    createdAt: "2026-07-15T00:00:00.000Z",
    updatedAt: "2026-07-15T00:00:00.000Z",
    labelIds: [],
    ...overrides,
  };
}

export function rpcInput(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error(
      `expected an RPC input object, got ${JSON.stringify(input)}`,
    );
  }
  return Object.fromEntries(Object.entries(input));
}

export function createMemoryStorage(
  initialEntries: Record<string, string> = {},
): Storage {
  const entries = new Map(Object.entries(initialEntries));
  return {
    get length() {
      return entries.size;
    },
    clear: () => {
      entries.clear();
    },
    getItem: (key) => entries.get(key) ?? null,
    key: (index) => [...entries.keys()][index] ?? null,
    removeItem: (key) => {
      entries.delete(key);
    },
    setItem: (key, value) => {
      entries.set(key, String(value));
    },
  };
}

/** Render the retained hosted board with a test-only request adapter. */
export function taskTab(_app: unknown) {
  const descriptor = { id: "task", context: { kind: "thread" }, availability: "fixed", experimental_target: { validate: (v: unknown): v is { taskKey: string } => typeof v === "object" && v !== null && typeof (v as { taskKey?: unknown }).taskKey === "string" } } as const;
  return { layout: "flush" as const, component: (props: ExperimentalThreadTabProps) => createElement(ThreadBoard, { threadId: props.threadId, target: experimental_useFixedTabTarget(descriptor) }) };
}

/** Fakes the GitHub PR Status keyed `pullRequests` read from a per-environment lookup. */
export function prStatusPlugin(lookup: (args: { environmentId: string }) => unknown) {
  return {
    callRpc: async ({ input }: { input?: unknown }) => {
      const { keys } = input as { keys: string[] };
      return Object.fromEntries(
        await Promise.all(keys.map(async (key) => [key, await lookup({ environmentId: key })] as const)),
      );
    },
  } as never;
}

/** A fixed tab of the Work Board page side panel. */
export function navTab(app: { tabs: readonly { id: string; context: { kind: string } }[] }, id: string) {
  const tab = app.tabs.find((candidate) => candidate.id === id && candidate.context.kind === "nav-panel");
  if (!tab) throw new Error(`Work Board page tab ${id} is not registered`);
  return tab as unknown as { component: ComponentType<PluginNavPanelProps>; layout?: "flush" | "padded" };
}

/** Waits until a rendered view shows the board's columns. */
export function waitForBoard(slot: { container: HTMLElement }) {
  return waitFor(() => {
    if (!slot.container.querySelector('[data-board-column="todo"]')) throw new Error("The board is not shown yet");
  });
}
