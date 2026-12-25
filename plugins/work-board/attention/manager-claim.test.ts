import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { captureProject } from "../archive/storage";
import { registerAttention } from "./rpc";

const PROJECT = "proj_example";
const OLD = "thr_previous";
const NEW = "thr_successor";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(disposers.splice(0).map((dispose) => dispose())); });

function fixture(old: string | null = OLD) {
  const thread = (id: string, fields: Parameters<typeof makeThreadResponse>[0] = {}) =>
    makeThreadResponse({ id, projectId: PROJECT, ...fields });
  const read = vi.fn(async ({ threadId }: { threadId: string }) => thread(threadId));
  const notice = vi.fn(async (_: unknown) => ({ id: "notice_example", created: true }));
  const { bb, harness } = createFakePluginHost({
    pluginId: "work-board",
    sdk: { threads: { get: read }, plugins: { callRpc: notice } } as never,
  });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const tracker = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue", linkedBbProjectId: PROJECT });
  const db = bb.storage.database();
  const setManager = (manager: string | null) => harness.callRpc("updateAttentionManager", { projectId: tracker.id, manager });
  if (old) db.prepare("INSERT INTO attention_manager(tracker_id, manager) VALUES (?, ?)").run(tracker.id, old);
  registerAttention(bb);
  disposers.push(() => harness.dispose());
  const tool = harness.inspection.registrations.agentTools.find(({ name }) => name === "work_board_claim_manager")!;
  const claim = (threadId = NEW, signal = new AbortController().signal) => tool.execute({}, { threadId, projectId: PROJECT, signal });
  const config = () => harness.callRpc("config.get", { projectId: tracker.id, key: "manager" }, { experimental_caller: { kind: "plugin", pluginId: "spawn-gate" } });
  const audit = () => db.prepare("SELECT * FROM attention_manager_claims ORDER BY revision").all();
  const settings = () => harness.callRpc("getAttentionSettings", { projectId: tracker.id });
  const revert = (claimId: unknown) => harness.callRpc("revertAttentionManagerClaim", { projectId: tracker.id, claimId });
  const publicManager = () => harness.callRpc("projectManager.v1", { bbProjectId: PROJECT });
  return { bb, harness, db, tracker, store, thread, read, notice, setManager, tool, claim, config, audit, settings, revert, publicManager };
}

const refused = { isError: true };
const assigned = /now the Work Board manager/;

it("binds an exact cross-project Oracle pair and preserves it on refused writes", async () => {
  const f = fixture(null);
  const pair = { projectId: f.tracker.id, bbProjectId: PROJECT, threadId: "thr_oracle" };
  await f.harness.callRpc("updateOracleBinding", pair);
  const read = () => f.harness.callRpc("getOracleSettings", { projectId: f.tracker.id });
  expect(await read()).toMatchObject({ bbProjectId: PROJECT, threadId: "thr_oracle", mode: "test" });
  for (const fields of [{ projectId: "proj_other" }, { archivedAt: 1 }, { deletedAt: 1 }, { status: "stopping" as const }, { originKind: "fork" as const, originPluginId: "side-chat", visibility: "hidden" as const }]) {
    f.read.mockResolvedValueOnce(f.thread("thr_other", fields));
    await expect(f.harness.callRpc("updateOracleBinding", { ...pair, threadId: "thr_other" })).rejects.toThrow();
    expect(await read()).toMatchObject({ bbProjectId: PROJECT, threadId: "thr_oracle", mode: "test" });
  }
  await expect(f.harness.callRpc("updateOracleBinding", pair, { experimental_caller: { kind: "plugin", pluginId: "example-plugin" } })).rejects.toThrow(/by the project manager or the owner/);
  await expect(f.harness.callRpc("updateOracleMode", { projectId: f.tracker.id, mode: "unknown" })).rejects.toThrow();
  await expect(f.harness.callRpc("updateProject", { projectId: f.tracker.id, oracleThreadId: "thr_other" })).rejects.toThrow();
  await expect(f.harness.callRpc("config.set", { projectId: f.tracker.id, key: "oracleThreadId", value: "thr_other" })).rejects.toThrow();
  f.read.mockRejectedValueOnce(new Error("unavailable"));
  await f.harness.callRpc("updateOracleBinding", { ...pair, bbProjectId: null, threadId: null });
  expect(await read()).toMatchObject({ bbProjectId: null, threadId: null, mode: "test" });
});

it("does not let a pending Oracle bind undo a later Clear", async () => {
  const f = fixture(null);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.read.mockImplementation(async ({ threadId }) => { await gate; return f.thread(threadId); });
  const pending = f.harness.callRpc("updateOracleBinding", { projectId: f.tracker.id, bbProjectId: PROJECT, threadId: "thr_oracle" });
  await vi.waitFor(() => expect(f.read).toHaveBeenCalled());
  await f.harness.callRpc("updateOracleBinding", { projectId: f.tracker.id, bbProjectId: null, threadId: null });
  release();
  await expect(pending).rejects.toThrow(/superseded/);
  expect(await f.harness.callRpc("getOracleSettings", { projectId: f.tracker.id })).toMatchObject({ bbProjectId: null, threadId: null });
});

it("records each change of manager once, and keeps the history until the tracker goes", async () => {
  const f = fixture(null);
  const history = () => f.db.prepare("SELECT thread_id, started_at, ended_at FROM manager_history ORDER BY id").all();
  const at = (hour: number) => `2026-10-11T${hour}:00:00.000Z`;
  const row = (thread_id: string, from: number, to: number | null) => ({ thread_id, started_at: at(from), ended_at: to === null ? null : at(to) });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(at(10)));
    await f.setManager(OLD);
    vi.setSystemTime(new Date(at(11)));
    await f.setManager(OLD);
    expect(history()).toEqual([row(OLD, 10, null)]);
    f.read.mockImplementation(async ({ threadId }) => f.thread(threadId, { archivedAt: threadId === OLD ? 1 : null }));
    vi.setSystemTime(new Date(at(12)));
    expect(await f.claim()).toMatch(assigned);
    expect(history()).toEqual([row(OLD, 10, 12), row(NEW, 12, null)]);
    vi.setSystemTime(new Date(at(13)));
    await f.revert((f.audit()[0] as { id: string }).id);
    const reverted = [row(OLD, 10, 12), row(NEW, 12, 13), row(OLD, 13, null)];
    expect(history()).toEqual(reverted);
    await f.harness.emitThreadEvent("thread.archived", { thread: f.thread(OLD, { archivedAt: 1 }) as never });
    expect(history()).toEqual(reverted);
    vi.setSystemTime(new Date(at(14)));
    await f.setManager(null);
    expect(history()).toEqual([row(OLD, 10, 12), row(NEW, 12, 13), row(OLD, 13, 14)]);
    expect(f.store.tasks.deleteProject(f.tracker.id)).toBe(true);
    expect(history()).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps Oracle settings out of archives and deletes them with the tracker", () => {
  const f = fixture(null);
  f.db.prepare("INSERT INTO oracle_settings(tracker_id, bb_project_id, thread_id) VALUES (?, ?, ?)").run(f.tracker.id, "proj_example", "thr_oracle");
  expect(JSON.stringify(captureProject(f.bb, f.store, f.tracker.id))).not.toContain("thr_oracle");
  expect(f.store.tasks.deleteProject(f.tracker.id)).toBe(true);
  expect(f.db.prepare("SELECT * FROM oracle_settings WHERE tracker_id=?").get(f.tracker.id)).toBeUndefined();
});

it.each(["idle", "stopped", "error", "stopping"])("keeps an existing %s manager", async (status) => {
  const f = fixture();
  f.read.mockImplementation(async ({ threadId }) => f.thread(threadId, { status: status as never }));
  expect(await f.claim()).toMatchObject(refused);
  expect(f.audit()).toEqual([]);
  expect(f.notice).not.toHaveBeenCalled();
});

it.each(["none", "archived", "deleted", "not_found"] as const)("claims a vacancy with host evidence: %s", async (cause) => {
  const f = fixture(cause === "none" ? null : OLD);
  f.read.mockImplementation(async ({ threadId }) => {
    if (threadId !== OLD) return f.thread(threadId);
    if (cause === "not_found") throw Object.assign(new Error("Missing session"), { code: "thread_not_found" });
    return f.thread(threadId, cause === "archived" ? { archivedAt: 1 } : { deletedAt: 1 });
  });
  expect(await f.claim()).toMatch(assigned);
  expect(await f.config()).toMatchObject({ projectId: f.tracker.id, values: { manager: NEW } });
  expect(f.audit()).toMatchObject([{ actor: NEW, manager: NEW, previous_manager: cause === "none" ? null : OLD, cause, revision: 1 }]);
  expect(await f.claim()).toMatchObject(refused);
  expect(f.audit()).toHaveLength(1);
});

it("checks verified context, the exact caller read, and a unique project link", async () => {
  const f = fixture(null);
  expect(f.tool.parse({ threadId: NEW })).toMatchObject({ ok: false });
  expect(await f.tool.execute({}, undefined as never)).toMatchObject(refused);
  expect(await f.tool.execute({}, { projectId: "proj_missing", threadId: NEW, signal: new AbortController().signal })).toMatchObject(refused);
  for (const fields of [
    { projectId: "proj_other" }, { id: "thr_other" }, { archivedAt: 1 }, { deletedAt: 1 },
    { status: "stopping" as const }, { originKind: "fork" as const, originPluginId: "side-chat", visibility: "hidden" as const },
  ]) {
    f.read.mockResolvedValueOnce(f.thread(NEW, fields));
    expect(await f.claim()).toMatchObject(refused);
  }
  f.read.mockResolvedValueOnce({ id: NEW, projectId: PROJECT } as never);
  expect(await f.claim()).toMatchObject(refused);
  f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "blue", linkedBbProjectId: PROJECT });
  expect(await f.claim()).toMatchObject(refused);
  expect(f.audit()).toEqual([]);
});

it("fails closed on a transient host error or a mismatched archived manager response", async () => {
  const f = fixture();
  f.read.mockRejectedValueOnce(new Error("Timed out"));
  expect(await f.claim()).toMatchObject(refused);
  f.read.mockResolvedValueOnce(f.thread("thr_unrelated", { archivedAt: 1 }));
  expect(await f.claim()).toMatchObject(refused);
  expect(f.audit()).toEqual([]);
});

it("commits exactly one simultaneous claim for an absent assignment row", async () => {
  const f = fixture(null);
  const both = await Promise.all([f.claim(), f.claim("thr_other")]);
  expect(both.filter((result) => typeof result === "string")).toHaveLength(1);
  expect(both.filter((result) => typeof result !== "string")).toEqual([expect.objectContaining(refused)]);
  expect(f.audit()).toHaveLength(1);
});

it.each(["owner-reassigns", "relinks", "unarchives", "cancels-tool"] as const)("does not write when the world changes during verification: %s", async (change) => {
  const f = fixture();
  const cancellation = new AbortController();
  let archived = true;
  f.read.mockImplementation(async ({ threadId }) => {
    if (threadId === OLD) return f.thread(OLD, { archivedAt: archived ? 1 : null });
    if (change === "owner-reassigns") { await f.setManager("thr_owner_pick"); await f.setManager(OLD); }
    if (change === "relinks") f.store.tasks.updateProject(f.tracker.id, { linkedBbProjectId: "proj_relinked" });
    if (change === "unarchives") {
      archived = false;
      await f.harness.emitThreadEvent("thread.unarchived", { thread: f.thread(OLD) as never });
    }
    if (change === "cancels-tool") cancellation.abort();
    return f.thread(NEW);
  });
  expect(await f.claim(NEW, cancellation.signal)).toMatchObject(refused);
  expect(f.audit()).toEqual([]);
});

it("queues the owner notice atomically and retries an ambiguous delivery with the same stable identity", async () => {
  const f = fixture(null);
  const published = new Set<string>();
  f.notice.mockImplementation(async (request) => {
    const { input } = request as { input: { tickId: string } };
    const seen = published.has(input.tickId);
    published.add(input.tickId);
    if (!seen) throw new Error("Response lost after delivery");
    return { id: "notice_example", created: false };
  });
  expect(await f.claim()).toMatch(assigned);
  await f.harness.runSchedule("manager-claim-notices");
  expect(f.audit()).toMatchObject([{ notice_delivered: 0, notice_attempts: 1 }]);
  await f.harness.runSchedule("manager-claim-notices");
  await f.harness.runSchedule("manager-claim-notices");
  expect(f.notice).toHaveBeenCalledTimes(2);
  expect(published.size).toBe(1);
  expect(f.audit()).toMatchObject([{ notice_delivered: 1 }]);
  const { input } = f.notice.mock.calls[0]![0] as { input: Record<string, unknown> };
  expect(input).toMatchObject({ source: "work-board", projectId: PROJECT, markdown: expect.stringContaining(NEW) });
  expect(input).not.toHaveProperty("threadId");
  expect(input).not.toHaveProperty("cardId");
});

it("restores even an archived manager, rejects peers and supplied actor fields, and leaves archives unchanged", async () => {
  const f = fixture();
  f.read.mockImplementation(async ({ threadId }) => f.thread(threadId, { archivedAt: threadId === OLD ? 1 : null }));
  const snapshot = () => captureProject(f.bb, f.store, f.tracker.id);
  const before = snapshot();
  expect(await f.claim()).toMatch(assigned);
  const { managerClaimId } = await f.settings() as { managerClaimId: string };
  expect(managerClaimId).toBeTruthy();
  const input = { projectId: f.tracker.id, claimId: managerClaimId };
  await expect(f.harness.callRpc("revertAttentionManagerClaim", input, { experimental_caller: { kind: "plugin", pluginId: "example" } })).rejects.toThrow(/owner app/i);
  await expect(f.harness.callRpc("revertAttentionManagerClaim", { ...input, actor: OLD })).rejects.toThrow();
  expect(snapshot()).toEqual(before);
  expect(await f.revert(managerClaimId)).toEqual({ manager: OLD });
  expect(f.audit()).toMatchObject([{ revision: 1, revert_revision: 2, reverted_at: expect.any(String) }]);
  expect(await f.settings()).toMatchObject({ managerClaimId: null });
  await expect(f.revert(managerClaimId)).rejects.toThrow(/assignment has changed/i);
  expect(snapshot()).toEqual(before);
});

it("cannot use an earlier claim to undo a later manual appointment of the same session", async () => {
  const f = fixture(null);
  expect(await f.claim()).toMatch(assigned);
  const { managerClaimId } = await f.settings() as { managerClaimId: string };
  await f.setManager("thr_interim");
  await f.setManager(NEW);
  await expect(f.revert(managerClaimId)).rejects.toThrow(/assignment has changed/i);
  expect(await f.config()).toMatchObject({ values: { manager: NEW } });
  expect(await f.settings()).toMatchObject({ managerClaimId: null });
});

it("rolls back the assignment if the claim audit cannot be saved", async () => {
  const f = fixture(null);
  f.db.exec(`CREATE TRIGGER reject_claim BEFORE INSERT ON attention_manager_claims BEGIN
    SELECT RAISE(ABORT, 'Claim audit unavailable');
  END;`);
  await expect(f.claim()).rejects.toThrow("Claim audit unavailable");
  expect(await f.config()).toMatchObject({ values: { manager: null } });
  expect(f.audit()).toEqual([]);
  expect(f.notice).not.toHaveBeenCalled();
});

it("does not revive a manager DoD grant after a claim and owner revert", async () => {
  const f = fixture();
  const { registerDodRpc } = await import("../dod/rpc");
  const { registerDodTool } = await import("../dod/service");
  registerDodRpc(f.bb, f.store);
  registerDodTool(f.bb, f.store);
  f.store.tasks.updateProject(f.tracker.id, { dodEnabled: "on" });
  const task = f.store.tasks.createTask({ projectId: f.tracker.id, title: "Example", dodItems: ["item"] });
  const item = (f.db.prepare("SELECT id FROM task_dod_items WHERE task_id=?").get(task.id) as { id: string }).id;
  const detail = "https://example.com/run";
  const issued = await f.harness.callAgentTool("work_board_authorize_dod", { kind: "check", key: task.id, id: item, checked: true, detail }, { threadId: OLD } as never);
  const text = typeof issued === "string" ? issued : issued.content.map(part => part.type === "text" ? part.text : "").join("");
  const authorization = /wbsr_[\w-]+/.exec(text)?.[0];
  expect(authorization).toBeTruthy();
  f.read.mockImplementation(async ({ threadId }) => threadId === OLD ? f.thread(threadId, { archivedAt: 1 }) : f.thread(threadId));
  expect(await f.claim()).toMatch(assigned);
  const claimId = (f.audit()[0] as { id: string }).id;
  await f.revert(claimId);
  await expect(f.harness.callRpc("dodSetChecked", { key: task.id, id: item, checked: true, detail, authorization })).rejects.toThrow();
});

it("shows a self-assignment and its revert in the public manager read", async () => {
  const f = fixture();
  f.read.mockImplementation(async ({ threadId }) => f.thread(threadId, { archivedAt: threadId === OLD ? 1 : null }));
  const archived = { status: "unavailable", reason: "manager_archived" };
  expect(await f.publicManager()).toMatchObject(archived);
  expect(await f.claim()).toMatch(assigned);
  expect(await f.publicManager()).toMatchObject({ status: "assigned", manager: { threadId: NEW } });
  await f.revert((f.audit()[0] as { id: string }).id);
  expect(await f.publicManager()).toMatchObject(archived);
});

it("keeps no deletion evidence and writes nothing on a public manager read", async () => {
  const f = fixture();
  f.read.mockImplementationOnce(async () => f.thread(OLD, { deletedAt: 1 }));
  const changes = () => (f.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
  const before = changes();
  expect(await f.publicManager()).toMatchObject({ status: "unavailable", reason: "manager_deleted" });
  expect(changes()).toBe(before);
  f.read.mockImplementation(async ({ threadId }) => {
    if (threadId === OLD) throw new Error("Timed out");
    return f.thread(threadId);
  });
  expect(await f.settings()).toMatchObject({ managerLookup: { status: "unavailable" } });
  expect(await f.claim()).toMatchObject(refused);
  expect(f.audit()).toEqual([]);
});

it("hands an active rotation to a new child and makes it independent before the claim", async () => {
  const f = fixture();
  const started = new Date(Date.now() - 1000).toISOString();
  const expires = new Date(Date.now() + 60_000).toISOString();
  f.db.prepare("INSERT INTO manager_rotations(id, tracker_id, manager, state, started_at, expires_at) VALUES (?, ?, ?, 'active', ?, ?)").run("rotation_example", f.tracker.id, OLD, started, expires);
  f.read.mockImplementation(async ({ threadId }) => f.thread(threadId, threadId === NEW ? { parentThreadId: OLD, createdAt: Date.now() } : {}));
  const update = vi.fn(async () => f.thread(NEW, { parentThreadId: null }));
  f.harness.sdk.stub("threads.update", update as never);
  expect(await f.claim()).toMatch(/now the Work Board manager/);
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ threadId: NEW, parentThreadId: null }));
  expect(f.audit()).toMatchObject([{ cause: "rotation", manager: NEW }]);
  expect(f.db.prepare("SELECT state, successor FROM manager_rotations WHERE id=?").get("rotation_example")).toEqual({ state: "done", successor: NEW });
  expect(await f.settings()).toMatchObject({ manager: NEW, rotation: null });
});

it("leaves the role in place on detach failure and permits the same successor to retry", async () => {
  const f = fixture();
  f.db.prepare("INSERT INTO manager_rotations(id, tracker_id, manager, state, started_at, expires_at) VALUES (?, ?, ?, 'active', ?, ?)").run("rotation_example", f.tracker.id, OLD, new Date(Date.now()-1000).toISOString(), new Date(Date.now()+60_000).toISOString());
  f.read.mockImplementation(async ({ threadId }) => f.thread(threadId, threadId === NEW ? { parentThreadId: OLD, createdAt: Date.now() } : {}));
  const update = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(f.thread(NEW, { parentThreadId: null }));
  f.harness.sdk.stub("threads.update", update as never);
  expect(await f.claim()).toMatchObject(refused);
  expect(await f.settings()).toMatchObject({ manager: OLD, rotation: { state: "active" } });
  expect(await f.claim()).toMatch(assigned);
});

it("refuses a child created before the rotation and a claim after expiry", async () => {
  const f = fixture();
  const started = Date.now();
  f.db.prepare("INSERT INTO manager_rotations(id, tracker_id, manager, state, started_at, expires_at) VALUES (?, ?, ?, 'active', ?, ?)").run("rotation_example", f.tracker.id, OLD, new Date(started).toISOString(), new Date(started+60_000).toISOString());
  f.read.mockImplementation(async ({ threadId }) => f.thread(threadId, threadId === NEW ? { parentThreadId: OLD, createdAt: started-1000 } : {}));
  expect(await f.claim()).toMatchObject(refused);
  f.db.prepare("UPDATE manager_rotations SET expires_at=? WHERE id=?").run(new Date(started-1).toISOString(), "rotation_example");
  f.read.mockImplementation(async ({ threadId }) => f.thread(threadId, threadId === NEW ? { parentThreadId: OLD, createdAt: started+1 } : {}));
  expect(await f.claim()).toMatchObject(refused);
  expect(await f.settings()).toMatchObject({ manager: OLD });
});

it("keeps the successor and transferred children when the old manager is archived", async () => {
  const f = fixture();
  f.db.prepare("INSERT INTO manager_rotations(id, tracker_id, manager, state, started_at, expires_at) VALUES (?, ?, ?, 'active', ?, ?)").run("rotation_example", f.tracker.id, OLD, new Date(Date.now()-1000).toISOString(), new Date(Date.now()+60_000).toISOString());
  const parents = new Map<string, string | null>([[NEW, OLD], ["thr_worker", OLD]]);
  f.read.mockImplementation(async ({ threadId }) => f.thread(threadId, threadId === NEW ? { parentThreadId: parents.get(NEW), createdAt: Date.now() } : {}));
  f.harness.sdk.stub("threads.update", async ({ threadId, parentThreadId }: { threadId: string; parentThreadId?: string | null }) => {
    parents.set(threadId, parentThreadId ?? null);
    return f.thread(threadId, { parentThreadId: parentThreadId ?? null });
  });
  const result = await f.claim();
  expect(result).toEqual(expect.stringContaining(`bb thread update <child> --parent-thread ${NEW}`));
  await f.bb.sdk.threads.update({ threadId: "thr_worker", parentThreadId: NEW });
  const archived = new Set([OLD, ...Array.from(parents).filter(([, parent]) => parent === OLD).map(([id]) => id)]);
  expect(archived.has(NEW)).toBe(false);
  expect(archived.has("thr_worker")).toBe(false);
});

it("lists unanswered manager reports in the successor instructions", async () => {
  const f = fixture();
  const pending = f.store.tasks.createTask({ projectId: f.tracker.id, title: "Pending" });
  const answered = f.store.tasks.createTask({ projectId: f.tracker.id, title: "Answered" });
  const reported = (title: string, signal: string, until: string | null) => {
    const task = f.store.tasks.createTask({ projectId: f.tracker.id, title });
    f.db.prepare("UPDATE tasks SET pending_report_id=?, progress_kind=NULL WHERE id=?").run(`report_${task.id}`, task.id);
    f.db.prepare("INSERT INTO task_pauses(id, task_id, source, signal, thread_id, reason, started_at, until, applied) VALUES (?, ?, 'manual', ?, 'thr_lead', 'Waiting', ?, ?, 1)")
      .run(`pause_${task.id}`, task.id, signal, new Date(Date.now()-60_000).toISOString(), until);
    return task;
  };
  const later = new Date(Date.now()+60_000).toISOString();
  const paused = reported("Paused", "manual", later);
  const expired = reported("Pause run out", "manual", new Date(Date.now()-1_000).toISOString());
  const blocked = reported("Waits for a predecessor", "held", null);
  f.db.prepare("UPDATE tasks SET pending_report_id=?, progress_kind=NULL WHERE id=?").run("report_example", pending.id);
  f.db.prepare("UPDATE tasks SET pending_report_id=NULL, progress_kind=NULL WHERE id=?").run(answered.id);
  f.db.prepare("INSERT INTO manager_rotations(id, tracker_id, manager, state, started_at, expires_at) VALUES (?, ?, ?, 'active', ?, ?)").run("rotation_example", f.tracker.id, OLD, new Date(Date.now()-1000).toISOString(), new Date(Date.now()+60_000).toISOString());
  f.read.mockImplementation(async ({ threadId }) => f.thread(threadId, threadId === NEW ? { parentThreadId: OLD, createdAt: Date.now() } : {}));
  f.harness.sdk.stub("threads.update", async () => f.thread(NEW, { parentThreadId: null }));
  const result = await f.claim();
  expect(result).toEqual(expect.stringContaining(pending.key));
  expect(result).not.toEqual(expect.stringContaining(answered.key));
  const listed = /Review unanswered card reports: (.*)\./.exec(String(result))![1]!.split(", ");
  expect(listed).not.toContain(paused.key);
  expect(listed.sort()).toEqual([pending.key, expired.key, blocked.key].sort());
});

it("refuses an unrelated session even while a rotation is active", async () => {
  const f = fixture();
  f.db.prepare("INSERT INTO manager_rotations(id, tracker_id, manager, state, started_at, expires_at) VALUES (?, ?, ?, 'active', ?, ?)").run("rotation_example", f.tracker.id, OLD, new Date(Date.now()-1000).toISOString(), new Date(Date.now()+60_000).toISOString());
  f.read.mockImplementation(async ({ threadId }) => f.thread(threadId, threadId === NEW ? { parentThreadId: "thr_someone_else", createdAt: Date.now() } : {}));
  expect(await f.claim()).toMatchObject(refused);
  expect(await f.settings()).toMatchObject({ manager: OLD, rotation: { state: "active" } });
});
