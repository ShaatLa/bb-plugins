import { afterEach, describe, expect, it } from "vitest";
import { closureFixture, type ClosureFixture } from "./fixture";

const fixtures: ClosureFixture[] = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((f) => f.harness.dispose()));
});

/** A card whose sessions have real parents: the child count is every session below that was not archived. */
async function setup(options?: Parameters<typeof closureFixture>[0]) {
  const f = await closureFixture(options);
  fixtures.push(f);
  const under = (id: string | null | undefined, parent: string): boolean =>
    id != null && (id === parent || under(f.world.threads.get(id)?.parentThreadId, parent));
  f.harness.sdk.stub("threads.childSummary", async ({ threadId }: { threadId: string }) => ({
    nonDeletedChildCount: 0,
    unarchivedDescendantCount: [...f.world.threads].filter(([id, thread]) => under(thread.parentThreadId, threadId) && !f.world.archived.includes(id)).length,
  }));
  const set = (id: string, patch: Record<string, unknown>) => f.world.threads.set(id, { ...f.world.threads.get(id), ...patch } as never);
  /** A session linked to the card the way a Spawn Gate start or a manual attach leaves it: not spawned by Work Board. */
  const session = (task: { id: string }, id: string, extra: { parent?: string; working?: boolean } = {}) => {
    set(id, { parentThreadId: extra.parent ?? null, ...(extra.working ? { status: "active", runtime: { displayStatus: "active" } } : {}) });
    f.link(task, id, { spawned: false, origin: "manual", liveStatus: extra.working ? "working" : "idle" });
  };
  /** The turn of a working session ends. */
  const rest = async (id: string) => {
    set(id, { status: "idle", runtime: { displayStatus: "idle" } });
    await f.emit("thread.idle", id);
  };
  const left = (task: { id: string }) => f.comments(task).filter((body) => body.startsWith("Not archived after"));
  return { f, set, session, rest, left };
}

describe("closing a card archives its idle sessions", () => {
  it("archives a manually linked session and a reviewer child, then the lead linked first", async () => {
    const { f, session, left } = await setup();
    const task = f.card();
    session(task, "thr_lead");
    session(task, "thr_reviewer", { parent: "thr_lead" });
    session(task, "thr_manual");
    const { out } = await f.close(task);
    expect(out.map((entry) => entry.action)).toEqual(["archived", "archived", "archived"]);
    expect(f.world.archived).toEqual(["thr_reviewer", "thr_lead", "thr_manual"]);
    expect(left(task)).toEqual([]);
  });

  it("leaves a working session, says why, and archives it at its idle", async () => {
    const { f, session, rest, left } = await setup();
    const task = f.card();
    session(task, "thr_busy", { working: true });
    session(task, "thr_idle");
    await f.close(task);
    expect(f.world.archived).toEqual(["thr_idle"]);
    expect(left(task)).toEqual(["Not archived after EXA-1 was closed:\n- @thread:thr_busy — working: archived when its turn ends"]);
    await rest("thr_busy");
    expect(f.world.archived).toEqual(["thr_idle", "thr_busy"]);
  });

  it.each([["thr_lead", "thr_child"], ["thr_child", "thr_lead"]])("archives a lead and a child both working at close, %s idle first", async (first, second) => {
    const { f, session, rest, left } = await setup();
    const task = f.card();
    session(task, "thr_lead", { working: true });
    session(task, "thr_child", { parent: "thr_lead", working: true });
    const { out } = await f.close(task);
    expect(out).toEqual([
      { threadId: "thr_lead", action: "on_idle", reason: "decision pending" },
      { threadId: "thr_child", action: "on_idle", reason: null },
    ]);
    expect(left(task)[0]).toContain("- @thread:thr_lead — waiting for its child sessions");
    await rest(first);
    await rest(second);
    expect(f.world.archived).toEqual(["thr_child", "thr_lead"]);
  });

  it("archives an idle lead after the working child it waits for", async () => {
    const { f, session, rest } = await setup();
    const task = f.card();
    session(task, "thr_lead");
    session(task, "thr_child", { parent: "thr_lead", working: true });
    const { id, out } = await f.close(task);
    expect(out[0]).toEqual({ threadId: "thr_lead", action: "on_idle", reason: "decision pending" });
    expect(f.row(id, "thr_lead")).toMatchObject({ action: "on_idle", reason: "waiting for its child sessions" });
    expect(f.world.archived).toEqual([]);
    await rest("thr_child");
    expect(f.world.archived).toEqual(["thr_child", "thr_lead"]);
  });

  it("archives a lead that shares a dirty worktree once its child committed", async () => {
    const { f, set, session, rest } = await setup();
    const task = f.card();
    session(task, "thr_lead");
    session(task, "thr_child", { parent: "thr_lead", working: true });
    set("thr_child", { environmentId: "env_thr_lead" });
    f.world.worktrees.add("env_thr_lead");
    f.edit("thr_child");
    const { id } = await f.close(task);
    expect(f.row(id, "thr_lead")).toMatchObject({ action: "on_idle", reason: "waiting for its child sessions" });
    f.commit("thr_child");
    await rest("thr_child");
    expect(f.world.archived).toEqual(["thr_child", "thr_lead"]);
  });

  it("stops waiting for a child that failed", async () => {
    const { f, session } = await setup();
    const task = f.card();
    session(task, "thr_lead");
    session(task, "thr_child", { parent: "thr_lead", working: true });
    const { id } = await f.close(task);
    await f.harness.emitThreadEvent("thread.failed", { thread: f.thread("thr_child", { status: "error" }), error: null });
    expect(f.row(id, "thr_child")).toMatchObject({ action: "kept", reason: "thread failed" });
    expect(f.row(id, "thr_lead")).toMatchObject({ action: "kept", reason: "has live child threads" });
  });

  it("keeps a waiting lead that started a new turn", async () => {
    const { f, session, rest } = await setup();
    const task = f.card();
    session(task, "thr_lead");
    session(task, "thr_child", { parent: "thr_lead", working: true });
    const { id } = await f.close(task);
    await f.emit("thread.active", "thr_lead");
    await rest("thr_child");
    await rest("thr_lead");
    expect(f.world.archived).toEqual(["thr_child"]);
    expect(f.row(id, "thr_lead")).toMatchObject({ action: "kept", reason: "new turn after close" });
    expect(f.comments(task)).toContain("Thread detached (automatic): @thread:thr_lead started new work after EXA-1 was closed");
  });

  it("decides a waiting lead when its child is kept, and says why on the card", async () => {
    const { f, set, session, rest } = await setup();
    const task = f.card();
    session(task, "thr_lead");
    session(task, "thr_child", { parent: "thr_lead", working: true });
    const { id } = await f.close(task);
    set("thr_child", { pinnedAt: 1 });
    await rest("thr_child");
    expect(f.row(id, "thr_lead")).toMatchObject({ action: "kept", reason: "has live child threads" });
    expect(f.comments(task).some((body) => body === "Thread detached (automatic): @thread:thr_lead stayed after EXA-1 was closed; not archived: has live child threads")).toBe(true);
    expect(f.world.archived).toEqual([]);
  });

  it("keeps two sessions with unlinked children, neither waiting for the other", async () => {
    const { f, set, session } = await setup();
    const task = f.card();
    session(task, "thr_one");
    session(task, "thr_two");
    set("thr_one_child", { parentThreadId: "thr_one" });
    set("thr_two_child", { parentThreadId: "thr_two" });
    const { out } = await f.close(task);
    expect(out.map((entry) => `${entry.action} ${entry.reason}`)).toEqual(["kept has live child threads", "kept has live child threads"]);
    expect(f.world.archived).toEqual([]);
  });

  it("never archives a child that is not linked, and names it as the reason its parent stays", async () => {
    const { f, set, session, left } = await setup();
    const task = f.card();
    session(task, "thr_lead");
    set("thr_unlinked", { parentThreadId: "thr_lead" });
    await f.close(task);
    expect(f.world.archived).toEqual([]);
    expect(left(task)).toEqual(["Not archived after EXA-1 was closed:\n- @thread:thr_lead — has live child threads"]);
  });

  it("does not promise a working lead with an unlinked child, after its reviewer child was archived first", async () => {
    const { f, set, session, left } = await setup();
    const task = f.card();
    session(task, "thr_reviewer", { parent: "thr_lead" });
    session(task, "thr_lead", { working: true });
    set("thr_unlinked", { parentThreadId: "thr_lead" });
    const { out } = await f.close(task);
    expect(out).toEqual([
      { threadId: "thr_reviewer", action: "archived", reason: null },
      { threadId: "thr_lead", action: "kept", reason: "has live child threads" },
    ]);
    expect(left(task)).toEqual(["Not archived after EXA-1 was closed:\n- @thread:thr_lead — has live child threads"]);
  });

  it("writes no comment when archiving is off", async () => {
    const { f, session, left } = await setup({ projectSettings: { archiveThreadsOnClose: "off" } });
    const task = f.card();
    session(task, "thr_lead");
    await f.close(task);
    expect(left(task)).toEqual([]);
  });
});

describe("sessions a close keeps", () => {
  const dirty = (f: ClosureFixture, id: string) => { f.world.worktrees.add(`env_${id}`); f.edit(id); };

  it("archives a worker whose worktree was dirty at the close and clean at its idle", async () => {
    const { f, session, rest } = await setup();
    const task = f.card();
    session(task, "thr_worker", { working: true });
    dirty(f, "thr_worker");
    await f.close(task);
    f.commit("thr_worker");
    await rest("thr_worker");
    expect(f.world.archived).toEqual(["thr_worker"]);
  });

  it("keeps a session whose worktree is still dirty at its idle", async () => {
    const { f, session, rest } = await setup();
    const task = f.card();
    session(task, "thr_worker", { working: true });
    dirty(f, "thr_worker");
    const { id } = await f.close(task);
    await rest("thr_worker");
    expect(f.row(id, "thr_worker")).toMatchObject({ action: "kept", reason: "uncommitted files in its worktree" });
    expect(f.world.archived).toEqual([]);
  });

  it("keeps a session whose worktree cannot be read, and archives uncommitted files outside a worktree", async () => {
    const { f, session } = await setup();
    const task = f.card();
    session(task, "thr_plain");
    f.edit("thr_plain");
    expect((await f.close(task)).out).toEqual([{ threadId: "thr_plain", action: "archived", reason: null }]);

    const other = f.card("Second");
    session(other, "thr_tree");
    f.world.worktrees.add("env_thr_tree");
    f.world.gitFail = true;
    expect((await f.close(other)).out).toEqual([{ threadId: "thr_tree", action: "kept", reason: "its worktree could not be read" }]);
  });

  it("keeps a session whose child appeared while its worktree was read", async () => {
    const { f, set, session } = await setup();
    const task = f.card();
    session(task, "thr_lead");
    f.harness.sdk.stub("environments.get", async ({ environmentId }: { environmentId: string }) => {
      set("thr_late", { parentThreadId: "thr_lead" });
      return { id: environmentId, status: "ready", isWorktree: false };
    });
    expect((await f.close(task)).out).toEqual([{ threadId: "thr_lead", action: "kept", reason: "has live child threads" }]);
    expect(f.world.archived).toEqual([]);
  });

  it("keeps the project manager", async () => {
    const { f, session } = await setup();
    const task = f.card();
    session(task, "thr_manager");
    await f.harness.callRpc("updateAttentionManager", { projectId: f.project.id, manager: "thr_manager" });
    expect((await f.close(task)).out).toEqual([{ threadId: "thr_manager", action: "kept", reason: "project manager" }]);
  });

  it("keeps a lead with another queued card, until that card closes", async () => {
    const { f, session } = await setup();
    const task = f.card();
    const next = f.card("Next", "todo");
    session(task, "thr_lead");
    f.bb.storage.database().prepare("INSERT INTO task_queue (task_id, project_id, thread_id, position, added_by, added_at) VALUES (?, ?, 'thr_lead', 1, 'owner', ?)").run(next.id, f.project.id, new Date().toISOString());
    expect((await f.close(task)).out).toEqual([{ threadId: "thr_lead", action: "kept", reason: "has queued card EXA-2" }]);

    session(next, "thr_lead");
    expect((await f.close(next)).out).toEqual([{ threadId: "thr_lead", action: "archived", reason: null }]);
  });

  it("does not keep a reviewer for the unapproved plan of the card being closed", async () => {
    const { f, session } = await setup();
    const task = f.card();
    session(task, "thr_reviewer");
    f.bb.storage.database().prepare("INSERT INTO task_plans (task_id, version, body, state, updated_at, author_kind, author_name, reviewer_kind, reviewer_thread) VALUES (?, 1, 'Plan', 'in_review', ?, 'agent', 'agent', 'thread', 'thr_reviewer')").run(task.id, new Date().toISOString());
    expect((await f.close(task, undefined, "canceled")).out).toEqual([{ threadId: "thr_reviewer", action: "archived", reason: null }]);
  });

  it("keeps a reviewer for an open card's plan, not for a canceled card's", async () => {
    const { f, session } = await setup();
    const first = f.card();
    const second = f.card("Second");
    for (const task of [first, second]) {
      session(task, "thr_reviewer");
      f.bb.storage.database().prepare("INSERT INTO task_plans (task_id, version, body, state, updated_at, author_kind, author_name, reviewer_kind, reviewer_thread) VALUES (?, 1, 'Plan', 'in_review', ?, 'agent', 'agent', 'thread', 'thr_reviewer')").run(task.id, new Date().toISOString());
    }
    expect((await f.close(first, undefined, "canceled")).out).toMatchObject([{ action: "kept" }]);
    expect((await f.close(second)).out).toEqual([{ threadId: "thr_reviewer", action: "archived", reason: null }]);
  });
});
