import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { rotationInstruction, successorInstruction } from "./manager-rotation-text";
import { registerAttention } from "./rpc";
import { activeRotation, failRotation } from "./manager-rotation";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(disposers.splice(0).map(dispose => dispose())); });
function fixture() {
  const get = vi.fn(async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "proj_example", environmentId: "env_example", status: "idle" }));
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: { threads: { get } } as never });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const tracker = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue", linkedBbProjectId: "proj_example" });
  const db = bb.storage.database();
  db.prepare("INSERT INTO attention_manager(tracker_id, manager, revision) VALUES (?, ?, 1)").run(tracker.id, "thr_old");
  registerAttention(bb);
  disposers.push(() => harness.dispose());
  const row = (expires: string) => db.prepare("INSERT INTO manager_rotations(id, tracker_id, manager, state, started_at, expires_at) VALUES (?, ?, ?, 'active', ?, ?)").run("rotation_example", tracker.id, "thr_old", new Date(Date.now() - 1000).toISOString(), expires);
  return { bb, harness, tracker, db, row, store };
}
it.each(["card", "script", null] as const)("includes the right identifiers and launch method: %s", method => {
  const text = rotationInstruction({ project: "proj_example", tracker: "EXA", manager: "thr_old", environment: "env_example", provider: "example-provider", method });
  for (const id of ["proj_example", "EXA", "thr_old"]) expect(text).toContain(id);
  expect(text).toContain(method === null ? "bb thread spawn" : "bb agent-spawn-gate start");
  expect(text).not.toContain(method === null ? "bb agent-spawn-gate start" : "bb thread spawn");
  expect(text).toContain("work_board_claim_manager");
  if (method !== "script") expect(text).toContain("env_example");
  expect(successorInstruction("EXA", "thr_old", "thr_new", ["EXA-1"])).toContain("EXA-1");
  expect(text).toContain("do not keep the handover anywhere but in that task text");
  expect(text).not.toContain("separate file");
  if (method === "script") expect(text.indexOf("project's rules describe")).toBeLessThan(text.indexOf("--role manager"));
});
it("stores active state and expires it on the next scheduler pass", async () => {
  const f = fixture();
  f.row(new Date(Date.now() + 60_000).toISOString());
  const settings = () => f.harness.callRpc("getAttentionSettings", { projectId: f.tracker.id });
  expect(await settings()).toMatchObject({ manager: "thr_old", rotation: { state: "active" } });
  f.db.prepare("UPDATE manager_rotations SET expires_at=? WHERE id=?").run(new Date(Date.now() - 1).toISOString(), "rotation_example");
  await f.harness.runSchedule("manager-rotation");
  expect(await settings()).toMatchObject({ manager: "thr_old", rotation: { state: "failed", reason: expect.stringMatching(/timed out/), successor: null } });
});
it("keeps the owner's manual choice and hides the warning when no successor is left open", async () => {
  const f = fixture();
  f.row(new Date(Date.now() + 60_000).toISOString());
  const send = vi.fn(async (_input: unknown) => ({}));
  f.harness.sdk.stub("threads.send", send as never);
  f.harness.sdk.stub("threads.list", async () => []);
  await f.harness.callRpc("updateAttentionManager", { projectId: f.tracker.id, manager: "thr_pick" });
  expect(f.db.prepare("SELECT state, reason FROM manager_rotations WHERE id=?").get("rotation_example")).toEqual({ state: "failed", reason: "The manager was changed manually." });
  expect(await f.harness.callRpc("getAttentionSettings", { projectId: f.tracker.id })).toMatchObject({ manager: "thr_pick", rotation: null });
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(JSON.stringify(send.mock.calls[0])).toContain("The manager was changed manually.");
});

it.each(["rejected", "no successor", "successor error", "successor archived", "successor ended"] as const)("closes a rotation after delivery evidence: %s", async scenario => {
  const f = fixture();
  f.row(new Date(Date.now() + 60_000).toISOString());
  const send = vi.fn(async (_input: unknown) => ({}));
  const archive = vi.fn(async () => ({}));
  f.harness.sdk.stub("threads.send", send as never);
  f.harness.sdk.stub("threads.archive", archive as never);
  f.harness.sdk.stub("threads.queuedMessages.list", async () => []);
  f.harness.sdk.stub("threads.events.list", async ({ types }: { types: string[] }) => {
    if (types[0] === "client/turn/requested") return [{ seq: 1, data: { requestId: "request_example", input: [{ type: "text", text: "<!-- work-board-rotation:rotation_example -->" }] }, scope: { kind: "thread" } }] as never;
    if (types[0] === "client/turn/rejected") return scenario === "rejected" ? [{ seq: 2, data: { requestId: "request_example" }, scope: { kind: "thread" } }] as never : [];
    if (types[0] === "turn/input/accepted") return [{ seq: 3, data: { clientRequestId: "request_example" }, scope: { kind: "turn", turnId: "turn_example" } }] as never;
    if (types[0] === "turn/completed") return [{ seq: 4, data: {}, scope: { kind: "turn", turnId: "turn_example" } }] as never;
    return [];
  });
  f.harness.sdk.stub("threads.list", async ({ archived }: { archived?: boolean }) => (((scenario === "successor error" || scenario === "successor ended") && !archived) || (scenario === "successor archived" && archived))
    ? [makeThreadResponse({ id: "thr_new", parentThreadId: "thr_old", projectId: "proj_example", status: scenario === "successor error" ? "error" : "idle", archivedAt: archived ? Date.now() : null, createdAt: Date.now(), queuedWork: "none" } as never)] as never : []);
  f.harness.sdk.stub("threads.output", async () => ({ output: "Declined for a reason" }));
  await new Promise(resolve => setTimeout(resolve, 0));
  await f.harness.runSchedule("manager-rotation");
  await vi.waitFor(() => {
    const row = f.db.prepare("SELECT state,reason FROM manager_rotations WHERE id=?").get("rotation_example") as { state: string; reason: string };
    expect(row.state).toBe("failed");
    expect(row.reason).toMatch(scenario === "rejected" ? /rejected/ : scenario === "no successor" ? /Declined for a reason/ : /stopped/);
  });
  expect(await f.harness.callRpc("getAttentionSettings", { projectId: f.tracker.id })).toMatchObject({ manager: "thr_old", rotation: { state: "failed" } });
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(JSON.stringify(send.mock.calls[0])).toContain("Manager rotation is off");
  expect(archive).not.toHaveBeenCalled();
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "proj_example", parentThreadId: threadId === "thr_new" ? "thr_old" : null, createdAt: Date.now() }));
  const tool = f.harness.inspection.registrations.agentTools.find(t => t.name === "work_board_claim_manager")!;
  expect(await tool.execute({}, { threadId: "thr_new", projectId: "proj_example", signal: new AbortController().signal })).toMatchObject({ isError: true });
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [] }) as never);
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "proj_example", environmentId: "env_example" }));
  await expect(f.harness.callRpc("rotateManager", { projectId: f.tracker.id })).resolves.toEqual({ ok: true });
});

it("starts through the owner RPC and stores a failed rotation if sending throws", async () => {
  const f = fixture();
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [] }) as never);
  f.harness.sdk.stub("threads.send", async () => { throw new Error("offline"); });
  await expect(f.harness.callRpc("rotateManager", { projectId: f.tracker.id }, { experimental_caller: { kind: "plugin", pluginId: "example" } })).rejects.toThrow(/owner app/);
  await expect(f.harness.callRpc("rotateManager", { projectId: f.tracker.id })).rejects.toThrow(/offline/);
  expect(await f.harness.callRpc("getAttentionSettings", { projectId: f.tracker.id })).toMatchObject({ manager: "thr_old", rotation: { state: "failed", reason: expect.stringMatching(/not delivered/) } });
});

it("expires even when a host delivery read never returns", async () => {
  const f = fixture();
  f.row(new Date(Date.now() + 60_000).toISOString());
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const read = vi.fn(async () => { await gate; return []; });
  f.harness.sdk.stub("threads.queuedMessages.list", read as never);
  await new Promise(resolve => setTimeout(resolve, 0));
  await f.harness.runSchedule("manager-rotation");
  await vi.waitFor(() => expect(read).toHaveBeenCalled());
  f.db.prepare("UPDATE manager_rotations SET expires_at=? WHERE id=?").run(new Date(Date.now()-1).toISOString(), "rotation_example");
  await f.harness.runSchedule("manager-rotation");
  expect(await f.harness.callRpc("getAttentionSettings", { projectId: f.tracker.id })).toMatchObject({ rotation: { state: "failed", reason: expect.stringMatching(/timed out/) } });
  release();
});

it("sends one marked instruction and keeps the rotation active until a claim", async () => {
  const f = fixture();
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [] }) as never);
  const send = vi.fn(async (_input: unknown) => ({}));
  f.harness.sdk.stub("threads.send", send as never);
  await expect(f.harness.callRpc("rotateManager", { projectId: f.tracker.id })).resolves.toEqual({ ok: true });
  expect(send).toHaveBeenCalledTimes(1);
  const input = JSON.stringify(send.mock.calls[0]);
  expect(input).toContain("work-board-rotation:");
  expect(input).toContain("proj_example");
  expect(input).toContain("thr_old");
  expect(input).toContain("env_example");
  expect(input).toContain("bb thread spawn");
  expect(await f.harness.callRpc("getAttentionSettings", { projectId: f.tracker.id })).toMatchObject({ rotation: { state: "active" } });
  await expect(f.harness.callRpc("rotateManager", { projectId: f.tracker.id })).rejects.toThrow(/already active/);
});


it("retains an active rotation across a new plugin instance and completes it on claim", async () => {
  const f = fixture();
  f.row(new Date(Date.now() + 60_000).toISOString());
  const restarted = createFakePluginHost({ pluginId: "work-board", sdk: { threads: { get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "proj_example", parentThreadId: threadId === "thr_new" ? "thr_old" : null, createdAt: Date.now() }) } } as never });
  const bb = { ...restarted.bb, storage: { ...restarted.bb.storage, database: () => f.db } };
  registerTasksApi(bb, createStore(bb));
  registerAttention(bb);
  disposers.push(() => restarted.harness.dispose());
  expect(await restarted.harness.callRpc("getAttentionSettings", { projectId: f.tracker.id })).toMatchObject({ rotation: { state: "active" } });
  restarted.harness.sdk.stub("threads.update", async () => makeThreadResponse({ id: "thr_new" }));
  const tool = restarted.harness.inspection.registrations.agentTools.find(t => t.name === "work_board_claim_manager")!;
  expect(await tool.execute({}, { threadId: "thr_new", projectId: "proj_example", signal: new AbortController().signal })).toMatch(/now the Work Board manager/);
  expect(await restarted.harness.callRpc("getAttentionSettings", { projectId: f.tracker.id })).toMatchObject({ manager: "thr_new", rotation: null });
});

it.each(["queued", "idle", "unreadable"] as const)("keeps the rotation active while delivery is %s", async scenario => {
  const f = fixture();
  f.row(new Date(Date.now() + 60_000).toISOString());
  f.harness.sdk.stub("threads.queuedMessages.list", async () => {
    if (scenario === "unreadable") throw new Error("offline");
    return scenario === "queued" ? [{ id: "msg_example", originPluginId: "work-board", content: [{ type: "text", text: "<!-- work-board-rotation:rotation_example -->" }] }] as never : [];
  });
  f.harness.sdk.stub("threads.events.list", async () => []);
  await new Promise(resolve => setTimeout(resolve, 0));
  await f.harness.runSchedule("manager-rotation");
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(await f.harness.callRpc("getAttentionSettings", { projectId: f.tracker.id })).toMatchObject({ manager: "thr_old", rotation: { state: "active" } });
});

it.each(["archived", "deleted"] as const)("fails if the old manager is %s", async scenario => {
  const f = fixture();
  f.row(new Date(Date.now() + 60_000).toISOString());
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "proj_example", ...(scenario === "archived" ? { archivedAt: Date.now() } : { deletedAt: Date.now() }) }));
  await new Promise(resolve => setTimeout(resolve, 0));
  await f.harness.runSchedule("manager-rotation");
  await vi.waitFor(() => expect(f.db.prepare("SELECT state FROM manager_rotations WHERE id=?").get("rotation_example")).toEqual({ state: "failed" }));
  expect(f.db.prepare("SELECT manager FROM attention_manager WHERE tracker_id=?").get(f.tracker.id)).toEqual({ manager: "thr_old" });
});

it("does not leave the manually selected successor named as open", async () => {
  const f = fixture();
  f.row(new Date(Date.now() + 60_000).toISOString());
  f.db.prepare("UPDATE manager_rotations SET successor=? WHERE id=?").run("thr_new", "rotation_example");
  const send = vi.fn(async (_input: unknown) => ({}));
  f.harness.sdk.stub("threads.send", send as never);
  await f.harness.callRpc("updateAttentionManager", { projectId: f.tracker.id, manager: "thr_new" });
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  const text = JSON.stringify(send.mock.calls[0]);
  expect(text).toContain("thr_new");
  expect(text).not.toContain("Successor left open");
  expect(text).not.toMatch(/archive/i);
  expect(await f.harness.callRpc("getAttentionSettings", { projectId: f.tracker.id })).toMatchObject({ manager: "thr_new", rotation: null });
});

it.each(["card", "script", "instruction"] as const)("sends the %s policy's concrete launch instruction", async method => {
  const f = fixture();
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "spawn-gate", enabled: true }] }) as never);
  f.harness.sdk.stub("plugins.callRpc", async () => ({ enabled: true, method }) as never);
  const send = vi.fn(async (_input: unknown) => ({}));
  f.harness.sdk.stub("threads.send", send as never);
  await f.harness.callRpc("rotateManager", { projectId: f.tracker.id });
  const text = JSON.stringify(send.mock.calls[0]);
  for (const value of ["proj_example", "EXA", "thr_old", "work_board_claim_manager"]) expect(text).toContain(value);
  expect(text).toContain(method === "instruction" ? "bb thread spawn" : "bb agent-spawn-gate start");
  expect(text).not.toContain(method === "instruction" ? "bb agent-spawn-gate start" : "bb thread spawn");
  if (method !== "script") expect(text).toContain("env_example");
});

it("excludes a card's planning child when checking for a successor", async () => {
  const f = fixture();
  const task = f.store.tasks.createTask({ projectId: f.tracker.id, title: "Example" });
  f.db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at) VALUES (?,?,?,?,?,?,?,?)").run("link_example", task.id, "thr_planner", "example", "Planner", "working", new Date().toISOString(), new Date().toISOString());
  f.row(new Date(Date.now() + 60_000).toISOString());
  f.harness.sdk.stub("threads.queuedMessages.list", async () => []);
  f.harness.sdk.stub("threads.events.list", async ({ types }: { types: string[] }) => {
    if (types[0] === "client/turn/requested") return [{ seq: 1, data: { requestId: "request_example", input: [{ type: "text", text: "<!-- work-board-rotation:rotation_example -->" }] }, scope: { kind: "thread" } }] as never;
    if (types[0] === "turn/input/accepted") return [{ seq: 3, data: { clientRequestId: "request_example" }, scope: { kind: "turn", turnId: "turn_example" } }] as never;
    if (types[0] === "turn/completed") return [{ seq: 4, data: {}, scope: { kind: "turn", turnId: "turn_example" } }] as never;
    return [];
  });
  f.harness.sdk.stub("threads.list", async ({ archived }: { archived?: boolean }) => archived ? [] : [makeThreadResponse({ id: "thr_planner", parentThreadId: "thr_old", projectId: "proj_example", status: "active", createdAt: Date.now() })] as never);
  await new Promise(resolve => setTimeout(resolve, 0));
  await f.harness.runSchedule("manager-rotation");
  await vi.waitFor(() => expect(f.db.prepare("SELECT reason FROM manager_rotations WHERE id=?").get("rotation_example")).toMatchObject({ reason: expect.stringMatching(/No successor/) }));
});

it("expires another rotation while a failure notice send is held", async () => {
  const f = fixture();
  f.row(new Date(Date.now() - 1).toISOString());
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const send = vi.fn(async () => { await gate; return {}; });
  f.harness.sdk.stub("threads.send", send as never);
  try {
    await f.harness.runSchedule("manager-rotation");
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    f.db.prepare("INSERT INTO manager_rotations(id, tracker_id, manager, state, started_at, expires_at) VALUES (?, ?, ?, 'active', ?, ?)").run("rotation_again", f.tracker.id, "thr_old", new Date(Date.now() - 2000).toISOString(), new Date(Date.now() - 1).toISOString());
    await f.harness.runSchedule("manager-rotation");
    expect(f.db.prepare("SELECT state FROM manager_rotations WHERE id=?").get("rotation_again")).toEqual({ state: "failed" });
  } finally { release(); }
});

it("records a still-running successor when a timeout ends the rotation", async () => {
  const f = fixture();
  f.row(new Date(Date.now() - 1).toISOString());
  f.harness.sdk.stub("threads.list", async ({ archived }: { archived?: boolean }) => archived ? [] : [makeThreadResponse({ id: "thr_new", parentThreadId: "thr_old", projectId: "proj_example", status: "active", createdAt: Date.now() })] as never);
  const send = vi.fn(async (_input: unknown) => ({}));
  f.harness.sdk.stub("threads.send", send as never);
  await f.harness.runSchedule("manager-rotation");
  await vi.waitFor(async () => expect(await f.harness.callRpc("getAttentionSettings", { projectId: f.tracker.id })).toMatchObject({ manager: "thr_old", rotation: { state: "failed", reason: expect.stringMatching(/timed out/), successor: "thr_new" } }));
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(JSON.stringify(send.mock.calls[0])).toContain("thr_new");
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "proj_example", parentThreadId: threadId === "thr_new" ? "thr_old" : null, createdAt: Date.now() }));
  const tool = f.harness.inspection.registrations.agentTools.find(t => t.name === "work_board_claim_manager")!;
  expect(await tool.execute({}, { threadId: "thr_new", projectId: "proj_example", signal: new AbortController().signal })).toMatchObject({ isError: true });
});


it("does not report an archived stored successor as left open", async () => {
  const f = fixture();
  f.row(new Date(Date.now() + 60_000).toISOString());
  f.db.prepare("UPDATE manager_rotations SET successor=? WHERE id=?").run("thr_new", "rotation_example");
  f.harness.sdk.stub("threads.list", async () => []);
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "proj_example", archivedAt: threadId === "thr_new" ? Date.now() : null }));
  const send = vi.fn(async (_input: unknown) => ({}));
  f.harness.sdk.stub("threads.send", send as never);
  failRotation(f.bb, activeRotation(f.db, f.tracker.id)!, "The rotation timed out.");
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  const text = JSON.stringify(send.mock.calls[0]);
  expect(text).not.toContain("Successor left open");
  expect(text).not.toContain("timed out..");
  expect(await f.harness.callRpc("getAttentionSettings", { projectId: f.tracker.id })).toMatchObject({ rotation: { state: "failed", successor: null } });
});

it("keeps the warning after a manual change when an open successor session remains", async () => {
  const f = fixture();
  f.row(new Date(Date.now() + 60_000).toISOString());
  f.harness.sdk.stub("threads.list", async ({ archived }: { archived?: boolean }) => archived ? [] : [
    makeThreadResponse({ id: "thr_open", parentThreadId: "thr_old", projectId: "proj_example", status: "idle", createdAt: Date.now() }),
  ] as never);
  const send = vi.fn(async (_input: unknown) => ({}));
  f.harness.sdk.stub("threads.send", send as never);
  await f.harness.callRpc("updateAttentionManager", { projectId: f.tracker.id, manager: "thr_pick" });
  await vi.waitFor(async () => expect(await f.harness.callRpc("getAttentionSettings", { projectId: f.tracker.id })).toMatchObject({
    manager: "thr_pick",
    rotation: { state: "failed", reason: "The manager was changed manually.", successor: "thr_open" },
  }));
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(JSON.stringify(send.mock.calls[0])).toContain("Successor left open: thr_open");
});

it("dismisses a failed warning across restarts and shows a newer failed rotation again", async () => {
  const f = fixture();
  f.row(new Date(Date.now() - 1).toISOString());
  await f.harness.runSchedule("manager-rotation");
  expect(await f.harness.callRpc("getAttentionSettings", { projectId: f.tracker.id })).toMatchObject({ rotation: { state: "failed" } });

  await expect(f.harness.callRpc("dismissRotationFailure", { projectId: f.tracker.id }, { experimental_caller: { kind: "plugin", pluginId: "example" } })).rejects.toThrow(/owner app/);
  await expect(f.harness.callRpc("dismissRotationFailure", { projectId: f.tracker.id })).resolves.toEqual({ ok: true });
  expect(await f.harness.callRpc("getAttentionSettings", { projectId: f.tracker.id })).toMatchObject({ rotation: null });

  const restarted = createFakePluginHost({ pluginId: "work-board" });
  const bb = { ...restarted.bb, storage: { ...restarted.bb.storage, database: () => f.db } };
  registerTasksApi(bb, createStore(bb));
  registerAttention(bb);
  disposers.push(() => restarted.harness.dispose());
  expect(await restarted.harness.callRpc("getAttentionSettings", { projectId: f.tracker.id })).toMatchObject({ rotation: null });

  f.db.prepare("INSERT INTO manager_rotations(id, tracker_id, manager, state, started_at, expires_at) VALUES (?, ?, ?, 'active', ?, ?)").run("rotation_second", f.tracker.id, "thr_old", new Date(Date.now() - 2000).toISOString(), new Date(Date.now() - 1).toISOString());
  await f.harness.runSchedule("manager-rotation");
  expect(await restarted.harness.callRpc("getAttentionSettings", { projectId: f.tracker.id })).toMatchObject({ rotation: { state: "failed", reason: expect.stringMatching(/timed out/) } });
});
