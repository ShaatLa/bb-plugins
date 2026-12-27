// @vitest-environment jsdom
// What the board, search and archive load and compare. Each case prints its numbers before it asserts them:
//   npx vitest run shell/read-volume.test.tsx
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { TaskSearch } from "../components/task-search";
import { tasksRpcContract } from "../shared/contract";
import { rpcInput } from "../test-fixtures";
import { ArchiveView } from "../views/archive";
import { pollBoardMetadata, syncBoardMetadata } from "../views/board/board-data";
import { listAllTasks, patchTasks, type TasksRpc } from "./data";
import { TasksRefreshProvider } from "./refresh";

window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await Promise.all(hosts.splice(0).map((host) => host.harness.dispose()));
});

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
// Written past the console so the numbers show for a passing run too.
const report = (name: string, rows: unknown[]) => process.stdout.write(`METRIC ${name} ${JSON.stringify(rows)}\n`);

interface Call { method: string; input: unknown; output: unknown }

function setup() {
  const host = createFakePluginHost({ pluginId: "work-board" });
  hosts.push(host);
  const store = createStore(host.bb);
  registerTasksApi(host.bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const calls: Call[] = [];
  const invoke = async (method: string, input: unknown) => {
    const output = await host.harness.callRpc(method, input);
    calls.push({ method, input, output });
    return output;
  };
  const rpc: TasksRpc = {
    async call(method, ...args) {
      return tasksRpcContract[method].output.parse(await invoke(method, args[0]));
    },
  };
  const slotRpc = Object.fromEntries(
    Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => invoke(method, input)]),
  );
  const addCards = (count: number, description: (index: number) => string, status = "todo") => store.transaction(() =>
    Array.from({ length: count }, (_, index) => {
      const task = store.tasks.createTask({ projectId: project.id, title: `Card ${index}`, description: description(index), status });
      return store.tasks.updateTask(task.id, { progressNote: "n".repeat(1024) });
    }));
  return { harness: host.harness, store, project, rpc, slotRpc, calls, addCards };
}

const body = (start = "") => start + "d".repeat(4096 - start.length);

it("reads the changed cards of a burst in one grouped read", async () => {
  const f = setup();
  const cards = f.addCards(26, () => body());
  const current = await listAllTasks(f.rpc, { projectId: f.project.id, omitBodies: true });
  const rows = [];
  for (const changed of [1, 10, 25]) {
    f.calls.length = 0;
    const next = await patchTasks(f.rpc, current, cards.slice(0, changed).map((task) => task.id), () => true);
    rows.push({
      changed,
      reads: f.calls.length,
      listReads: f.calls.filter((call) => call.method === "listTasks").length,
      responseBytes: f.calls.reduce((total, call) => total + bytes(call.output), 0),
      descriptionBytesKept: next!.reduce((total, task) => total + task.description.length, 0),
    });
  }
  report("burst", rows);
  expect(rows.map(({ reads, listReads, descriptionBytesKept }) => [reads, listReads, descriptionBytesKept]))
    .toEqual([[1, 0, 0], [1, 0, 0], [1, 0, 0]]);
  expect(rows[2]!.responseBytes).toBeLessThan(25 * 4096);
});

it("compares only the re-read row when the board is polled", async () => {
  const rows = [];
  for (const size of [100, 500, 2000]) {
    const activity = (attachedCount: number, checkedAt: string) => ({
      state: null, workingCount: 0, attachedCount, sessions: [], terminalWarning: false, hasFailure: false,
      diagnostics: { explanation: "", hasWorked: false, complete: true, checkedAt, inactiveSessions: [] },
    });
    const current = Array.from({ length: size }, (_, index) => ({
      taskId: `task-${index}`, attachmentCount: 0, taskThreads: [], threadHealth: { failed: [] }, staleStatusFlags: [],
      activity: activity(index === 0 ? 1 : 0, "2026-01-01T00:00:00.000Z"),
    }));
    const rpc = { call: async () => ({ metadata: [{ ...current[0]!, activity: activity(1, "2026-01-01T00:00:05.000Z") }] }) } as unknown as TasksRpc;
    const stringify = vi.spyOn(JSON, "stringify");
    const next = await pollBoardMetadata(rpc, current);
    const values = stringify.mock.calls.map(([value]) => value as unknown);
    stringify.mockRestore();
    rows.push({
      cards: size,
      arrayElements: values.reduce<number>((total, value) => total + (Array.isArray(value) ? value.length : 0), 0),
      rowsSerialized: values.filter((value) => typeof value === "object" && value !== null && "taskId" in value).length,
      sameObject: next === current,
    });
  }
  report("poll", rows);
  expect(rows.map(({ arrayElements, rowsSerialized, sameObject }) => [arrayElements, rowsSerialized, sameObject]))
    .toEqual([[0, 2, true], [0, 2, true], [0, 2, true]]);
});

it("finds removed cards in linear time", async () => {
  const rows = [];
  for (const size of [100, 500, 2000]) {
    const current = Array.from({ length: size }, (_, index) => ({ taskId: `task-${index}` })) as never[];
    let reads = 0;
    const ids = new Proxy(Array.from({ length: size - 1 }, (_, index) => `task-${index}`), {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      },
    });
    let rpcCalls = 0;
    const rpc = { call: async () => { rpcCalls++; return { metadata: [] }; } } as unknown as TasksRpc;
    const next = await syncBoardMetadata(rpc, current, ids);
    rows.push({ cards: size, idReads: reads, rows: next.length, rpcCalls });
  }
  report("removal", rows);
  for (const row of rows) {
    expect(row.idReads).toBeLessThanOrEqual(5 * row.cards);
    expect([row.rows, row.rpcCalls]).toEqual([row.cards - 1, 0]);
  }
});

describe("loads no unused text", () => {
  it("searches descriptions without notes or full cards", async () => {
    const rows = [];
    for (const size of [10, 100, 500]) {
      const f = setup();
      f.addCards(size, (index) => body(index === 0 ? "needle " : ""));
      const slot = renderSlot(
        { component: () => <TasksRefreshProvider><TaskSearch projectId={f.project.id} /></TasksRefreshProvider> },
        {},
        { rpc: f.slotRpc },
      );
      await waitFor(() => expect(f.calls.some((call) => call.method === "listTasks")).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 100));
      f.calls.length = 0;
      fireEvent.change(slot.getByRole("combobox", { name: "Search tasks" }), { target: { value: "needle" } });
      await slot.findByRole("option", { name: /EXA-1/ });
      await waitFor(() => expect(slot.queryByText("Searching descriptions…")).toBeNull());
      const responses = f.calls.map((call) => JSON.stringify(call.output)).join();
      rows.push({
        cards: size,
        calls: f.calls.length,
        responseBytes: f.calls.reduce((total, call) => total + bytes(call.output), 0),
        notesOrFullCards: responses.includes("progressNote") || responses.includes('"title"'),
      });
      slot.unmount();
      cleanup();
    }
    report("search", rows);
    expect(rows.map(({ calls, notesOrFullCards }) => [calls, notesOrFullCards])).toEqual([[1, false], [1, false], [1, false]]);
    // The full-card read this replaces took 2,825,618 bytes for 500 cards; the notes alone are 512,000 of them.
    expect(rows[2]!.responseBytes).toBeLessThanOrEqual(2_825_618 - 512_000);
  });

  it("lists the archive without descriptions or notes", async () => {
    const f = setup();
    f.addCards(500, () => body(), "done");
    for (const task of f.store.tasks.listTasks({ projectId: f.project.id })) f.store.tasks.setTaskArchived(task.id, true);
    const slot = renderSlot(
      { component: () => <TasksRefreshProvider><ArchiveView /></TasksRefreshProvider> },
      {},
      { rpc: f.slotRpc },
    );
    await slot.findByRole("button", { name: "Restore EXA-500" });
    const sent = rpcInput(f.calls.find((call) => call.method === "listTasks")!.input);
    const rows = [];
    for (const limit of [100, 500]) {
      const page = await f.rpc.call("listTasks", { ...sent, limit } as never);
      const control = await f.rpc.call("listTasks", { ...sent, limit, omitBodies: true } as never);
      const size = (result: unknown) => bytes(result);
      rows.push({
        rows: limit,
        responseBytes: size(page),
        controlBytes: size(control),
        textBytes: (page as { tasks: { description: string; progressNote: string | null }[] }).tasks
          .reduce((total, task) => total + task.description.length + (task.progressNote?.length ?? 0), 0),
      });
    }
    report("archive", rows);
    for (const row of rows) {
      expect(row.textBytes).toBe(0);
      expect(row.responseBytes).toBeLessThanOrEqual(row.controlBytes);
    }
  });
});
