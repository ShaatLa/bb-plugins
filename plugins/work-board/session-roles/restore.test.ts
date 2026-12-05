import { createFakePluginHost, makeThreadResponse, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { registerLifecycle } from "../lifecycle";
import { notifyThread, SessionEnvironmentGoneError } from "../steer";
import { recoverPendingRestores, restoreRetry, restoreSavedRole } from "./restore";
import { createOnceNotices } from "../notices/once";
import { deliverWithReceipt } from "../steer";
import { correctRole, replaceCatalog } from "./service";
import { DEFAULT_SESSION_ROLES } from "./catalog";

const harnesses: FakePluginHarness[] = [];
afterEach(async () => {
  restoreRetry.delaysMs = []; await Promise.all(harnesses.splice(0).map((h) => h.dispose())); });

type Thread = ReturnType<typeof makeThreadResponse>;

async function setup(options: { lifecycle?: boolean } = {}) {
  const threads = new Map<string, Thread>();
  const sent: Array<{ threadId: string; text: string }> = [];
  const updates: number[] = [];
  const environments = new Map<string, "ready" | "destroyed" | "transient" | "http404">();
  const queued: { rows: unknown[]; onList?: () => void } = { rows: [] };
  const hooks: { onEnvironmentRead?: () => void; onThreadRead?: (threadId: string) => void; failSend?: boolean } = {};
  const { bb, harness } = createFakePluginHost({
    pluginId: "work-board",
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          hooks.onThreadRead?.(threadId);
          const thread = threads.get(threadId);
          if (!thread) throw Object.assign(new Error("Missing thread"), { code: "thread_not_found" });
          return thread;
        },
        send: async ({ threadId, input }: { threadId: string; input: Array<{ type: string; text?: string }> }) => {
          if (hooks.failSend) throw Object.assign(new Error("connection lost"), {});
          sent.push({ threadId, text: input.map((part) => part.text ?? "").join("") });
          return { delivery: "queued", queuedMessage: { id: `q${sent.length}` } };
        },
        queuedMessages: { list: async () => { queued.onList?.(); return queued.rows as never[]; }, update: async () => { updates.push(1); return {} as never; } },
      },
      environments: {
        get: async ({ environmentId }: { environmentId: string }) => {
          hooks.onEnvironmentRead?.();
          const state = environments.get(environmentId);
          if (state === "transient") throw new Error("host busy");
          if (state === "http404") throw Object.assign(new Error("transport said 404"), { status: 404 });
          if (!state) throw Object.assign(new Error("no such environment"), { code: "environment_not_found" });
          return { status: state };
        },
      },
    } as never,
  });
  harnesses.push(harness);
  const store = createStore(bb);
  registerTasksApi(bb, store);
  if (options.lifecycle !== false) await registerLifecycle(bb, store);
  const db = bb.storage.database();
  const project = store.tasks.createProject({ name: "Restore", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Card" });
  const add = (id: string, role: string | null = null, extra: Partial<Parameters<typeof makeThreadResponse>[0]> = {}) => {
    threads.set(id, makeThreadResponse({ id, title: id, status: "idle", archivedAt: null, parentThreadId: null, ...extra }));
    store.tasks.upsertTaskThread({ taskId: task.id, threadId: id, presetName: "Attached", title: id, liveStatus: "idle", linkOrigin: "manual" });
    if (role) db.prepare("UPDATE task_threads SET role=? WHERE task_id=? AND thread_id=?").run(role, task.id, id);
  };
  const archive = async (id: string) => {
    const thread = { ...threads.get(id)!, archivedAt: 1 };
    threads.set(id, thread);
    await harness.emitThreadEvent("thread.archived", { thread });
  };
  /** The session is unarchived and attached to the card again; the restore runs after the write settles. */
  const resume = async (id: string) => {
    threads.set(id, { ...threads.get(id)!, archivedAt: null });
    store.tasks.upsertTaskThread({ taskId: task.id, threadId: id, presetName: "Attached", title: id, liveStatus: "idle", linkOrigin: "manual" });
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const role = (id: string) => store.tasks.getTaskThreadByThreadId(task.id, id)?.role ?? null;
  const log = () => store.tasks.listComments(task.id).map((comment) => comment.body);
  const saved = () => db.prepare("SELECT thread_id, role FROM task_role_restorations").all();
  return { bb, harness, store, db, task, project, threads, sent, updates, queued, environments, hooks, add, archive, resume, role, log, saved };
}

it("gives the last role back to a session that resumes with the role free", async () => {
  const f = await setup();
  f.add("thr_lead", "lead");
  f.add("thr_a", "planner");
  await f.archive("thr_a");
  expect(f.saved()).toEqual([{ thread_id: "thr_a", role: "planner" }]);
  await f.resume("thr_a");
  expect(f.role("thr_a")).toBe("planner");
  expect(f.log().filter((line) => line.includes("changed from none to planner (by Work Board, role restore)"))).toHaveLength(1);
  expect(f.saved()).toEqual([]);
  expect(f.sent).toEqual([]);
});

it("keeps the role empty and tells the lead when a live session holds it", async () => {
  const f = await setup();
  f.add("thr_lead", "lead");
  f.add("thr_a", "planner");
  await f.archive("thr_a");
  f.add("thr_b", "planner");
  await f.resume("thr_a");
  expect(f.role("thr_a")).toBeNull();
  expect(f.log().some((line) => line.includes("Role planner was not restored to @thread:thr_a on EXA-1: @thread:thr_b already holds it"))).toBe(true);
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0]).toMatchObject({ threadId: "thr_lead" });
  expect(f.sent[0]!.text).toContain("already holds it");
});

it("restores the role beside a holder that is no longer live", async () => {
  const f = await setup();
  f.add("thr_a", "critic");
  await f.archive("thr_a");
  f.add("thr_b", "critic");
  f.threads.delete("thr_b");
  await f.resume("thr_a");
  expect(f.role("thr_a")).toBe("critic");
});

it("does not restore a role that was removed from the catalog", async () => {
  const f = await setup();
  f.add("thr_lead", "lead");
  f.add("thr_a", "planner");
  await f.archive("thr_a");
  replaceCatalog(f.db, { projectId: f.project.id, roles: DEFAULT_SESSION_ROLES.filter((entry) => entry.key !== "planner"), expectedRevision: 0, actor: { kind: "owner" } });
  await f.resume("thr_a");
  expect(f.role("thr_a")).toBeNull();
  expect(f.log().some((line) => line.includes("no longer one of the project's session roles"))).toBe(true);
  expect(f.sent).toHaveLength(1);
});

it("tells the manager when there is no reachable lead, and writes only the card line when there is nobody", async () => {
  const f = await setup();
  f.add("thr_a", "planner");
  f.add("thr_b", "planner");
  await f.archive("thr_a");
  await f.resume("thr_a");
  expect(f.sent).toEqual([]);
  expect(f.log().some((line) => line.includes("not restored"))).toBe(true);
  f.add("thr_manager");
  f.db.prepare("INSERT INTO attention_manager (tracker_id, manager) VALUES (?, 'thr_manager') ON CONFLICT(tracker_id) DO UPDATE SET manager='thr_manager'").run(f.project.id);
  f.db.prepare("UPDATE task_threads SET role='planner' WHERE thread_id='thr_a'").run();
  await f.archive("thr_a");
  await f.resume("thr_a");
  expect(f.sent.map((entry) => entry.threadId)).toEqual(["thr_manager"]);
});

it("saves nothing for an empty role, a cleared role, a release, a detach or a former lead", async () => {
  const f = await setup();
  f.add("thr_empty");
  f.add("thr_cleared", "planner");
  f.db.prepare("UPDATE task_threads SET role=NULL WHERE thread_id='thr_cleared'").run();
  f.add("thr_detached", "planner");
  f.add("thr_former", "lead");
  f.db.prepare("UPDATE task_threads SET historical_lead=1 WHERE thread_id='thr_former'").run();
  f.add("thr_released", "executor");
  await f.archive("thr_empty");
  await f.archive("thr_cleared");
  await f.archive("thr_former");
  f.store.tasks.retireTaskThread(f.store.tasks.getTaskThreadByThreadId(f.task.id, "thr_released")!.id, "released");
  f.store.tasks.deleteTaskThread(f.store.tasks.getTaskThreadByThreadId(f.task.id, "thr_detached")!.id);
  expect(f.saved()).toEqual([]);
  await f.resume("thr_former");
  expect(f.role("thr_former")).toBeNull();
  expect(f.log().filter((line) => line.includes("not restored"))).toEqual([]);
});

it("drops an older saved role when a later archive has none, and when the attachment is detached", async () => {
  const f = await setup();
  f.add("thr_a", "planner");
  await f.archive("thr_a");
  // The older record is still there (the session was never attached again); a deleted session or a detach leaves no claim.
  f.db.prepare("UPDATE task_threads SET role=NULL").run();
  f.add("thr_a");
  f.threads.set("thr_a", { ...f.threads.get("thr_a")!, archivedAt: 1 });
  f.store.tasks.deleteTaskThread(f.store.tasks.getTaskThreadByThreadId(f.task.id, "thr_a")!.id);
  expect(f.saved()).toEqual([]);
});

it("restores a current lead only while the lead slot is open, and never a former lead", async () => {
  const f = await setup();
  f.add("thr_a", "lead");
  await f.archive("thr_a");
  expect(f.saved()).toEqual([{ thread_id: "thr_a", role: "lead" }]);
  await f.resume("thr_a");
  expect(f.role("thr_a")).toBe("lead");
  await f.archive("thr_a");
  f.add("thr_b", "lead");
  await f.resume("thr_a");
  expect(f.role("thr_a")).toBeNull();
  expect(f.role("thr_b")).toBe("lead");
  expect(f.db.prepare("SELECT historical_lead FROM task_threads WHERE thread_id='thr_b'").get()).toEqual({ historical_lead: 0 });
  expect(f.log().some((line) => line.includes("is the card's lead now"))).toBe(true);
});

it("keeps an explicitly selected role and spends the saved one", async () => {
  const f = await setup();
  f.add("thr_a", "planner");
  await f.archive("thr_a");
  f.threads.set("thr_a", { ...f.threads.get("thr_a")!, archivedAt: null });
  f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId: "thr_a", presetName: "Attached", title: "thr_a", liveStatus: "idle", linkOrigin: "manual" });
  f.db.prepare("UPDATE task_threads SET role='critic' WHERE thread_id='thr_a'").run();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(f.role("thr_a")).toBe("critic");
  expect(f.saved()).toEqual([]);
  expect(f.log().filter((line) => line.includes("not restored"))).toEqual([]);
});

it("repeats nothing on a second reattach of the same archive episode", async () => {
  const f = await setup();
  f.add("thr_lead", "lead");
  f.add("thr_a", "planner");
  await f.archive("thr_a");
  await f.resume("thr_a");
  expect(f.role("thr_a")).toBe("planner");
  f.store.tasks.deleteTaskThread(f.store.tasks.getTaskThreadByThreadId(f.task.id, "thr_a")!.id);
  await f.resume("thr_a");
  expect(f.role("thr_a")).toBeNull();
  expect(f.log().filter((line) => line.includes("changed from none to planner"))).toHaveLength(1);
  expect(f.sent).toEqual([]);
});

it("leaves a role that a person assigned while the restore was reading the host alone", async () => {
  const f = await setup();
  f.add("thr_lead", "lead");
  f.add("thr_a", "planner", { environmentId: "env_ok" });
  f.environments.set("env_ok", "ready");
  await f.archive("thr_a");
  f.hooks.onEnvironmentRead = () => { f.db.prepare("UPDATE task_threads SET role='executor' WHERE thread_id='thr_a'").run(); };
  await f.resume("thr_a");
  expect(f.role("thr_a")).toBe("executor");
  expect(f.log().filter((line) => line.includes("changed from none to planner"))).toEqual([]);
});

it("skips the restore for a destroyed environment and keeps the attachment", async () => {
  const f = await setup();
  f.add("thr_lead", "lead");
  f.add("thr_a", "planner", { environmentId: "env_gone" });
  f.environments.set("env_gone", "destroyed");
  await f.archive("thr_a");
  await f.resume("thr_a");
  expect(f.store.tasks.getTaskThreadByThreadId(f.task.id, "thr_a")).toBeDefined();
  expect(f.role("thr_a")).toBeNull();
  expect(f.log().some((line) => line.includes("environment is gone"))).toBe(true);
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0]!.threadId).toBe("thr_lead");
});

it("restores through a transient environment read error", async () => {
  const f = await setup();
  f.add("thr_a", "planner", { environmentId: "env_busy" });
  f.environments.set("env_busy", "transient");
  await f.archive("thr_a");
  await f.resume("thr_a");
  expect(f.role("thr_a")).toBe("planner");
});

it("refuses a send to a session whose environment is destroyed or not found, before any queue write", async () => {
  const f = await setup();
  f.add("thr_gone", null, { environmentId: "env_gone" });
  f.add("thr_missing_env", null, { environmentId: "env_unknown" });
  f.add("thr_busy", null, { environmentId: "env_busy" });
  f.add("thr_plain");
  f.environments.set("env_gone", "destroyed");
  f.environments.set("env_busy", "transient");
  await expect(notifyThread(f.bb, "thr_gone", "hello")).rejects.toBeInstanceOf(SessionEnvironmentGoneError);
  await expect(notifyThread(f.bb, "thr_missing_env", "hello")).rejects.toThrow("Start a fresh session");
  expect(await deliverWithReceipt(f.bb, "thr_gone", "hello", "<!-- m -->")).toMatchObject({ outcome: "failed" });
  expect(f.sent).toEqual([]);
  await notifyThread(f.bb, "thr_busy", "hello");
  await notifyThread(f.bb, "thr_plain", "hello");
  expect(f.sent.map((entry) => entry.threadId)).toEqual(["thr_busy", "thr_plain"]);
});

it("refuses a dispatch to a session whose environment is gone before any reservation or send", async () => {
  const f = await setup();
  f.add("thr_gone", null, { environmentId: "env_gone" });
  f.environments.set("env_gone", "destroyed");
  const { delegateToExistingThread } = await import("../delegate");
  const beforeSend = vi.fn();
  await expect(delegateToExistingThread(f.bb, f.store, { taskId: f.task.id, threadId: "thr_gone" }, { beforeSend })).rejects.toThrow("Start a fresh session");
  expect(beforeSend).not.toHaveBeenCalled();
  expect(f.sent).toEqual([]);
});

it("a bare transport 404 on the environment read is not a destroyed environment", async () => {
  const f = await setup();
  f.add("thr_a", null, { environmentId: "env_404" });
  f.environments.set("env_404", "http404");
  await notifyThread(f.bb, "thr_a", "hello");
  expect(f.sent.map((entry) => entry.threadId)).toEqual(["thr_a"]);
});

it("drops a notice that went stale while the environment was being checked, before any append or send", async () => {
  const f = await setup();
  f.add("thr_a", null, { environmentId: "env_ok" });
  f.environments.set("env_ok", "ready");
  let wanted = true;
  f.hooks.onEnvironmentRead = () => { wanted = false; };
  expect(await notifyThread(f.bb, "thr_a", "hello", () => wanted)).toBe(false);
  expect(f.sent).toEqual([]);
  let guard = true;
  f.hooks.onEnvironmentRead = () => { guard = false; };
  expect(await deliverWithReceipt(f.bb, "thr_a", "hello", "<!-- m -->", { fresh: true, guard: () => guard })).toMatchObject({ outcome: "failed", error: expect.stringContaining("no longer due") });
  expect(f.sent).toEqual([]);
});

it("keeps a newer archive episode when a stale handler wakes after its host read", async () => {
  const f = await setup();
  f.add("thr_lead", "lead");
  f.add("thr_a", "planner");
  await f.archive("thr_a");
  let once = true;
  f.hooks.onThreadRead = (id) => {
    if (id !== "thr_a" || !once) return;
    once = false;
    // While the first handler waits: the session is attached again, takes another role, is archived and attached again.
    f.threads.set("thr_a", { ...f.threads.get("thr_a")!, archivedAt: null });
    f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId: "thr_a", presetName: "Attached", title: "thr_a", liveStatus: "idle", linkOrigin: "manual" });
    f.db.prepare("DELETE FROM task_role_restorations").run();
    f.db.prepare("UPDATE task_threads SET role='critic' WHERE thread_id='thr_a'").run();
    f.store.tasks.retireTaskThread(f.store.tasks.getTaskThreadByThreadId(f.task.id, "thr_a")!.id, "archived");
    f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId: "thr_a", presetName: "Attached", title: "thr_a", liveStatus: "idle", linkOrigin: "manual" });
  };
  f.threads.set("thr_a", { ...f.threads.get("thr_a")!, archivedAt: null });
  f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId: "thr_a", presetName: "Attached", title: "thr_a", liveStatus: "idle", linkOrigin: "manual" });
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(f.role("thr_a")).toBe("critic");
  expect(f.log().filter((line) => line.includes("changed from none to"))).toHaveLength(1);
  expect(f.log().filter((line) => line.includes("changed from none to planner"))).toEqual([]);
  expect(f.saved()).toEqual([]);
});

it("keeps the saved role for a later try when the host read of the resumed session is transient", async () => {
  const f = await setup();
  f.add("thr_lead", "lead");
  f.add("thr_a", "planner");
  await f.archive("thr_a");
  let failing = true;
  f.hooks.onThreadRead = (id) => { if (id === "thr_a" && failing) throw new Error("host busy"); };
  await f.resume("thr_a");
  expect(f.role("thr_a")).toBeNull();
  expect(f.saved()).toEqual([{ thread_id: "thr_a", role: "planner" }]);
  expect(f.log().filter((line) => line.includes("not restored"))).toEqual([]);
  expect(f.sent).toEqual([]);
  failing = false;
  await restoreSavedRole(f.bb, f.store, f.task.id, "thr_a");
  expect(f.role("thr_a")).toBe("planner");
  expect(f.saved()).toEqual([]);
});

it("records a terminal failure once on the card for a notice to a destroyed environment, and still retries a transient one", async () => {
  const f = await setup();
  f.add("thr_gone", null, { environmentId: "env_gone" });
  f.add("thr_busy", null, { environmentId: "env_busy" });
  f.environments.set("env_gone", "destroyed");
  f.environments.set("env_busy", "transient");
  f.db.exec("CREATE TABLE example_notice (id TEXT PRIMARY KEY, project_id TEXT, task_id TEXT, task_key TEXT, setter TEXT, state TEXT, attempts INTEGER, recipient TEXT, attempted_at TEXT, next_at TEXT, cursor TEXT, last_error TEXT, created_at TEXT)");
  const insert = (id: string, recipient: string) => f.db.prepare("INSERT INTO example_notice VALUES (?, ?, ?, 'EXA-1', 'thr_setter', 'pending', 0, ?, NULL, NULL, NULL, NULL, ?)").run(id, f.project.id, f.task.id, recipient, new Date().toISOString());
  insert("n_gone", "thr_gone");
  insert("n_busy", "thr_busy");
  const drain = createOnceNotices({ table: "example_notice", key: "id", order: "created_at", label: "Example notice", marker: (row) => `<!-- example:${row.id} -->`, text: () => "Example notice.", direct: true });
  await drain(f.bb);
  await drain(f.bb);
  const row = (id: string) => f.db.prepare("SELECT state, attempts, next_at, last_error FROM example_notice WHERE id = ?").get(id) as { state: string; attempts: number; next_at: string | null; last_error: string | null };
  expect(row("n_gone")).toMatchObject({ state: "on_card", attempts: 1, next_at: null });
  expect(row("n_gone").last_error).toContain("Start a fresh session");
  expect(f.log().filter((line) => line.includes("Not delivered to thr_gone"))).toHaveLength(1);
  expect(row("n_busy").state).toBe("sent");
  expect(f.sent.map((entry) => entry.threadId)).toEqual(["thr_busy"]);
});

/** A restart: the store and its records survive, nothing that ran in memory does. */
const reattachWithoutHandler = async (f: Awaited<ReturnType<typeof setup>>, id: string) => {
  f.store.tasks.retireTaskThread(f.store.tasks.getTaskThreadByThreadId(f.task.id, id)!.id, "archived");
  f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId: id, presetName: "Attached", title: id, liveStatus: "idle", linkOrigin: "manual" });
  await new Promise((resolve) => setTimeout(resolve, 20));
};
const recover = async (f: Awaited<ReturnType<typeof setup>>) => { recoverPendingRestores(f.bb, f.store); await new Promise((resolve) => setTimeout(resolve, 40)); };

it("resumes a reattachment that was waiting for its role when the plugin restarted, once", async () => {
  const f = await setup({ lifecycle: false });
  f.add("thr_a", "planner");
  await reattachWithoutHandler(f, "thr_a");
  expect(f.role("thr_a")).toBeNull();
  expect(f.db.prepare("SELECT role, link_id IS NOT NULL AS tied FROM task_role_restorations").all()).toEqual([{ role: "planner", tied: 1 }]);
  await recover(f);
  expect(f.role("thr_a")).toBe("planner");
  expect(f.saved()).toEqual([]);
  await recover(f);
  expect(f.log().filter((line) => line.includes("changed from none to planner"))).toHaveLength(1);
});

it("never applies a record to a later attachment of the same session after a restart", async () => {
  const f = await setup({ lifecycle: false });
  f.add("thr_a", "planner");
  await reattachWithoutHandler(f, "thr_a");
  // The first attachment vanished without the detach that would have dropped the record; a later one took its place.
  f.db.prepare("DELETE FROM task_threads WHERE thread_id = 'thr_a'").run();
  f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId: "thr_a", presetName: "Attached", title: "thr_a", liveStatus: "idle", linkOrigin: "manual" });
  await recover(f);
  expect(f.role("thr_a")).toBeNull();
  expect(f.saved()).toEqual([]);
  expect(f.log().filter((line) => line.includes("restored") || line.includes("changed from none"))).toEqual([]);
});

it("does not overwrite an intentional change of the same attachment after a restart", async () => {
  const f = await setup({ lifecycle: false });
  f.add("thr_a", "planner");
  await reattachWithoutHandler(f, "thr_a");
  f.db.prepare("UPDATE task_threads SET role='critic' WHERE thread_id='thr_a'").run();
  await recover(f);
  expect(f.role("thr_a")).toBe("critic");
  expect(f.saved()).toEqual([]);
});

it("commits the refusal line with the spent record, so a lost notice is neither retried nor forgotten", async () => {
  const f = await setup();
  f.add("thr_lead", "lead");
  f.add("thr_a", "planner");
  await f.archive("thr_a");
  f.add("thr_b", "planner");
  f.hooks.failSend = true;
  await f.resume("thr_a");
  expect(f.role("thr_a")).toBeNull();
  expect(f.saved()).toEqual([]);
  expect(f.log().filter((line) => line.includes("Role planner was not restored"))).toHaveLength(1);
  f.hooks.failSend = false;
  await recover(f);
  await restoreSavedRole(f.bb, f.store, f.task.id, "thr_a");
  expect(f.log().filter((line) => line.includes("Role planner was not restored"))).toHaveLength(1);
  expect(f.sent).toEqual([]);
});

it("names a card that moved to another project as moved", async () => {
  const f = await setup({ lifecycle: false });
  f.add("thr_a", "planner");
  await reattachWithoutHandler(f, "thr_a");
  const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "red" });
  f.store.tasks.moveTaskToProject(f.task.id, other.id);
  await recover(f);
  expect(f.role("thr_a")).toBeNull();
  expect(f.log().some((line) => line.includes("moved to another project after the role was saved"))).toBe(true);
  expect(f.saved()).toEqual([]);
});

it("retries a transient read of the resumed session by itself, without a detach or a relink", async () => {
  const f = await setup();
  restoreRetry.delaysMs = [10, 10];
  f.add("thr_lead", "lead");
  f.add("thr_a", "planner");
  await f.archive("thr_a");
  let failures = 2;
  f.hooks.onThreadRead = (id) => { if (id === "thr_a" && failures > 0) { failures--; throw new Error("host busy"); } };
  await f.resume("thr_a");
  await vi.waitFor(() => expect(f.role("thr_a")).toBe("planner"));
  expect(f.saved()).toEqual([]);
  expect(f.log().filter((line) => line.includes("changed from none to planner"))).toHaveLength(1);
});

it("keeps the record for the next start when the bounded retries run out", async () => {
  const f = await setup();
  restoreRetry.delaysMs = [10];
  f.add("thr_a", "planner");
  await f.archive("thr_a");
  f.hooks.onThreadRead = (id) => { if (id === "thr_a") throw new Error("host busy"); };
  await f.resume("thr_a");
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(f.role("thr_a")).toBeNull();
  expect(f.saved()).toEqual([{ thread_id: "thr_a", role: "planner" }]);
  f.hooks.onThreadRead = undefined as never;
  await recover(f);
  expect(f.role("thr_a")).toBe("planner");
});

it("a role set and cleared again on the same attachment cannot be restored through the old episode", async () => {
  const f = await setup({ lifecycle: false });
  f.add("thr_a", "planner");
  await reattachWithoutHandler(f, "thr_a");
  f.db.prepare("UPDATE task_threads SET role='critic' WHERE thread_id='thr_a'").run();
  f.db.prepare("UPDATE task_threads SET role=NULL WHERE thread_id='thr_a'").run();
  expect(f.saved()).toEqual([]);
  await recover(f);
  expect(f.role("thr_a")).toBeNull();
  expect(f.log().filter((line) => line.includes("changed from none") || line.includes("not restored"))).toEqual([]);
});

it("a stale flip during the queued-message lookup reaches neither an update nor a send", async () => {
  const f = await setup();
  f.add("thr_a");
  // No queued row: the lookup finds nothing to extend and the notice would be sent.
  let wanted = true;
  f.queued.onList = () => { wanted = false; };
  expect(await notifyThread(f.bb, "thr_a", "hello", () => wanted)).toBe(false);
  // Our own queued row, still editable: the lookup would lead to an update.
  wanted = true;
  f.queued.rows = [{ id: "q_old", state: "queued", editable: true, originPluginId: "work-board", updatedAt: "t", content: [{ type: "text", text: "[bb message from plugin:work-board]\n\nearlier" }] }];
  expect(await notifyThread(f.bb, "thr_a", "hello", () => wanted)).toBe(false);
  expect(f.updates).toEqual([]);
  expect(f.sent).toEqual([]);
  // A receipt with a guard never looks the queue up at all: it cannot append, only send, and the guard is read right before.
  let looked = false;
  f.queued.onList = () => { looked = true; };
  let guard = true;
  f.hooks.onEnvironmentRead = undefined as never;
  expect(await deliverWithReceipt(f.bb, "thr_a", "hello", "<!-- m -->", { fresh: true, guard: () => { const now = guard; guard = false; return now; } })).toMatchObject({ outcome: "failed" });
  expect(looked).toBe(false);
  expect(f.sent).toEqual([]);
});

const decide = (f: Awaited<ReturnType<typeof setup>>, id: string, role: string | null) =>
  f.db.transaction(() => correctRole(f.db, { task: { id: f.task.id, key: "EXA-1", projectId: f.project.id }, threadId: id, role, actor: { kind: "owner" }, store: f.store.tasks, path: "owner app" }))();

it("a role set and cleared by the owner while the restore awaits the host stays empty, with no automatic role audit", async () => {
  const f = await setup();
  f.add("thr_lead", "lead");
  f.add("thr_a", "planner");
  await f.archive("thr_a");
  f.hooks.onThreadRead = (id) => { if (id === "thr_a") { f.hooks.onThreadRead = undefined; decide(f, "thr_a", "critic"); decide(f, "thr_a", null); } };
  await f.resume("thr_a");
  expect(f.role("thr_a")).toBeNull();
  expect(f.saved()).toEqual([]);
  expect(f.log().filter((line) => line.includes("by Work Board, role restore") || line.includes("not restored"))).toEqual([]);
  expect(f.sent).toEqual([]);
});

it("an explicit clear of an already empty role settles the saved role, even though nothing changes", async () => {
  const f = await setup({ lifecycle: false });
  f.add("thr_a", "planner");
  await reattachWithoutHandler(f, "thr_a");
  expect(decide(f, "thr_a", null)).toBeNull();
  expect(f.saved()).toEqual([]);
  await recover(f);
  expect(f.role("thr_a")).toBeNull();
});

it("keeps the saved role through a refused role write, a status update and another upsert", async () => {
  const f = await setup({ lifecycle: false });
  f.add("thr_a", "planner");
  await reattachWithoutHandler(f, "thr_a");
  expect(() => decide(f, "thr_a", "not-a-role")).toThrow();
  const link = f.store.tasks.getTaskThreadByThreadId(f.task.id, "thr_a")!;
  f.store.tasks.updateTaskThreadStatus(link.id, "working");
  f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId: "thr_a", presetName: "Attached", title: "thr_a", liveStatus: "idle", linkOrigin: "manual" });
  expect(f.saved()).toEqual([{ thread_id: "thr_a", role: "planner" }]);
  await recover(f);
  expect(f.role("thr_a")).toBe("planner");
});
