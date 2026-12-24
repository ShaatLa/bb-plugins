import { afterEach, describe, expect, it, vi } from "vitest";
import { closureFixture, gate, type ClosureFixture } from "./fixture";

const fixtures: ClosureFixture[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(fixtures.splice(0).map((f) => f.harness.dispose())); });
async function setup() {
  const f = await closureFixture(); fixtures.push(f);
  f.bb.storage.database().prepare("UPDATE projects SET planning = 'optional'").run();
  return f;
}
function attach(f: ClosureFixture, task: { id: string }, id: string, role: string | null, ageMs = 0) {
  f.link(task, id, { spawned: false, origin: "manual" });
  f.bb.storage.database().prepare("UPDATE task_threads SET role = ?, updated_at = ? WHERE task_id = ? AND thread_id = ?")
    .run(role, new Date(Date.now() - ageMs).toISOString(), task.id, id);
}
const PLAN = "# Plan\n\n## Steps\nAdd the table.\n\n## Risks\nNone.\n";

async function plan(f: ClosureFixture, dedicated: boolean) {
  const task = f.card("Plan");
  const run = async (args: string[], threadId: string) => {
    const result = await f.harness.runCli(args, { threadId });
    expect(result, result.stderr).toMatchObject({ exitCode: 0 });
  };
  await run(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial"], "thr_author");
  f.world.threads.set("thr_reviewer", { parentThreadId: "thr_author" });
  attach(f, task, "thr_reviewer", "plan-review");
  await run(["plan", "submit", "EXA-1", "--reviewer", "thr_reviewer", ...(dedicated ? ["--dedicated-reviewer"] : [])], "thr_author");
  return { task, run };
}

describe("finished review sessions", () => {
  it.each([true, false])("archives an approved plan reviewer with legacy flag %s after service recreation", async (dedicated) => {
    const f = await setup(); const { run } = await plan(f, dedicated);
    await run(["plan", "approve", "EXA-1", "--version", "1"], "thr_reviewer");
    const { createClosureService } = await import("./service");
    await createClosureService(f.bb, f.store.tasks).archiveFinishedReviews();
    expect(f.world.archived).toEqual(["thr_reviewer"]);
  });

  it("keeps changes requested and archives after a later approval", async () => {
    const f = await setup(); const { run } = await plan(f, true);
    await run(["plan", "note", "EXA-1", "--version", "1", "--body", "Name the table."], "thr_reviewer");
    await run(["plan", "feedback", "EXA-1", "--version", "1"], "thr_reviewer");
    await f.store.closures.archiveFinishedReviews();
    expect(f.world.archived).toEqual([]);
    await run(["plan", "edit", "EXA-1", "--section", "Steps", "--body", "## Steps\nAdd the users table.\n", "--base-version", "1", "--summary", "Specify"], "thr_author");
    await run(["plan", "reply", "EXA-1", "N1", "--body", "Named it.", "--addressed"], "thr_author");
    await run(["plan", "submit", "EXA-1"], "thr_author");
    await run(["plan", "resolve", "EXA-1", "N1", "--version", "2"], "thr_reviewer");
    await run(["plan", "approve", "EXA-1", "--version", "2"], "thr_reviewer");
    const { createClosureService } = await import("./service");
    await createClosureService(f.bb, f.store.tasks).archiveFinishedReviews();
    expect(f.world.archived).toEqual(["thr_reviewer"]);
  });

  it("waits 30 minutes and excludes other roles", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
    const f = await setup(); const task = f.card();
    for (const [id, role] of [["thr_review", "review"], ["thr_code", "code-review"], ["thr_check", "check"], ["thr_lead", "lead"], ["thr_impl", "impl"], ["thr_none", null]] as const) attach(f, task, id, role);
    vi.setSystemTime(new Date("2026-01-01T12:29:59Z"));
    await f.store.closures.archiveFinishedReviews(); expect(f.world.archived).toEqual([]);
    vi.setSystemTime(new Date("2026-01-01T12:30:00Z"));
    const { createClosureService } = await import("./service");
    await createClosureService(f.bb, f.store.tasks).archiveFinishedReviews();
    expect(f.world.archived.sort()).toEqual(["thr_check", "thr_code", "thr_review"]);
  });

  it("keeps pinned, queued, parent, dirty, unreadable and other-work sessions", async () => {
    const f = await setup(); const task = f.card();
    for (const id of ["thr_pin", "thr_queue", "thr_child", "thr_dirty", "thr_other"]) attach(f, task, id, "review", 31 * 60_000);
    f.world.threads.set("thr_pin", { pinnedAt: 1 }); f.world.queue.set("thr_queue", 1); f.world.children.set("thr_child", 1);
    f.world.worktrees.add("env_thr_dirty"); f.edit("thr_dirty");
    f.link(f.card("Other"), "thr_other", { spawned: false, origin: "manual" });
    await f.store.closures.archiveFinishedReviews(); expect(f.world.archived).toEqual([]);
  });

  it("keeps a session when its worktree cannot be read", async () => {
    const f = await setup(); const task = f.card(); attach(f, task, "thr_unreadable", "check", 31 * 60_000);
    f.world.worktrees.add("env_thr_unreadable"); f.world.gitFail = true;
    await f.store.closures.archiveFinishedReviews(); expect(f.world.archived).toEqual([]);
  });

  it.each(["role", "updated_at"])("skips a candidate whose %s changes during checks", async (column) => {
    const f = await setup(); const task = f.card(); attach(f, task, "thr_review", "review", 31 * 60_000);
    const hold = gate(); f.world.getGate = hold.promise;
    const pass = f.store.closures.archiveFinishedReviews();
    f.bb.storage.database().prepare(`UPDATE task_threads SET ${column} = ? WHERE thread_id = ?`).run(column === "role" ? "impl" : new Date().toISOString(), "thr_review");
    hold.open(); await pass; expect(f.world.archived).toEqual([]);
  });

  it.each(["switch", "planning"])("archives nothing when %s is off", async (which) => {
    const f = await setup(); const { task, run } = await plan(f, false);
    await run(["plan", "approve", "EXA-1", "--version", "1"], "thr_reviewer");
    attach(f, task, "thr_check", "check", 31 * 60_000);
    f.bb.storage.database().prepare(`UPDATE projects SET ${which === "switch" ? "archive_reviewer_on_approval" : "planning"} = 'off'`).run();
    await f.store.closures.archiveFinishedReviews(); expect(f.world.archived).toEqual([]);
  });
});
