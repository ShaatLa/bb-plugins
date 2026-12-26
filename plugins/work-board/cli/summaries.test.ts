import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createStore, registerHandlers, registerTasksApi } from "../api";
import { createDependencyStore } from "../dependencies/store";
import { writeExemption } from "../plan-exemption/record";
import { writeCatalog } from "../session-roles/catalog";
import { DEFAULT_TASK_STATUSES } from "../shared/statuses";
import { createPlanStore } from "../plans/store";
import { registerTasksCli } from "./index";
import { createSummaries } from "./summaries";

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.dispose(); });
const worker = "thr_example";
function fixture() {
  const host = createFakePluginHost({ pluginId: "work-board" });
  hosts.push(host);
  const { bb, harness } = host;
  const store = createStore(bb);
  registerTasksApi(bb, store);
  registerTasksCli(bb, store, { name: "Work Board", version: "test" });
  const db = bb.storage.database();
  const tasks = store.tasks;
  const project = tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const card = (status = "backlog") => tasks.createTask({ projectId: project.id, status, title: "Hidden title", description: "Hidden details" });
  const raw = async (...argv: string[]) => harness.runCli(argv, { threadId: worker });
  const json = async (...args: string[]) => {
    const result = await raw(...args, "--json");
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("Hidden");
    return JSON.parse(result.stdout);
  };
  const page = (...args: string[]) => json("attention", "--project", "EXA", ...args);
  const pre = (key: string) => json("preflight", key);
  const block = createDependencyStore(db, tasks).add;
  const link = (id: string, role: string | null) =>
    db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role) VALUES ('link',?,?, '', 'Hidden', 'idle',?,?,?)")
      .run(id, worker, new Date().toISOString(), new Date().toISOString(), role);
  return { bb, harness, db, store, tasks, project, card, raw, json, pre, page, block, link };
}

it("reads stored session facts without discovery, writes, notifications or SDK calls", async () => {
  const f = fixture();
  const task = f.card();
  expect((await f.pre(task.key)).session.state).toBe("unattached");
  f.link(task.id, null);
  expect((await f.pre(task.key)).session.state).toBe("unassigned");
  f.db.prepare("UPDATE task_threads SET role='executor'").run();
  const counters = () => [
    f.db.prepare<[], { n: number }>("SELECT total_changes() AS n").get()!.n,
    f.harness.realtimeSignals.length, f.harness.sdk.calls.length,
  ];
  const before = counters();
  expect(await f.pre(task.id)).toMatchObject({ key: task.key, session: { state: "assigned", role: "executor" }, planning: { mode: "off" } });
  expect((await f.raw("preflight", "exa-1")).stdout).toContain("executor");
  expect(await f.page()).toEqual({ scanned: 1, items: [], nextCursor: null });
  expect((await f.raw("attention", "--project", f.project.id)).stdout).toContain("flagged 0");
  expect(counters()).toEqual(before);
  f.db.prepare("UPDATE task_threads SET role='retired'").run();
  expect((await f.pre(task.key)).session).toMatchObject({ state: "assigned", role: "retired", inCatalog: false });
  f.db.prepare("UPDATE task_threads SET role='lead',historical_lead=1").run();
  expect((await f.pre(task.key)).session.state).toBe("former_lead");
});

it("keeps a current lead assignment visible after removal from the catalog", async () => {
  const f = fixture();
  const task = f.card();
  f.link(task.id, "lead");
  expect((await f.pre(task.key)).session.inCatalog).toBe(true);
  writeCatalog(f.db, f.project.id, [], 0);
  expect((await f.pre(task.key)).session).toMatchObject({ state: "assigned", role: "lead", inCatalog: false });
  expect((await f.raw("preflight", task.key)).stdout).toContain("lead assigned (not in catalog)");
});

it("uses the tracker Done role and keeps canceled and reopened predecessors", async () => {
  const f = fixture();
  const first = f.card("canceled"), second = f.card();
  f.block(second.id, first.id);
  const setDone = (done: string | null) => f.db.prepare("UPDATE projects SET workflow_policy=? WHERE id=?")
    .run(JSON.stringify({ doneStatus: done }), f.project.id);
  const check = async (count: number) => {
    const info = await f.pre(second.key);
    expect(info.predecessors.unmet).toBe(count);
    expect(info.predecessors.sample[0].satisfied).toBe(!count);
    expect((await f.page()).items.some((t: { key: string }) => t.key === second.key)).toBe(Boolean(count));
  };
  await check(1);
  f.tasks.updateProject(f.project.id, { statuses: [...DEFAULT_TASK_STATUSES, { id: "shipped", name: "Shipped" }] });
  setDone("shipped");
  f.tasks.updateTask(first.id, { status: "shipped" });
  await check(0);
  f.tasks.updateTask(first.id, { status: "todo" });
  await check(1);
  setDone(null);
  await check(1);
  expect((await f.pre(second.key)).unknown).toContain("done_status");
  expect((await f.page()).items).toContainEqual(expect.objectContaining({ key: second.key, unknown: ["done_status"] }));
});

it("does not mistake an optional plan or a closed card for a start instruction", async () => {
  const f = fixture();
  f.tasks.updateProject(f.project.id, { planning: "optional" });
  const task = f.card();
  expect(await f.pre(task.key)).toMatchObject({ planning: { mode: "optional", state: null }, reasons: [] });
  const closed = f.card("canceled");
  expect(await f.pre(closed.key)).toMatchObject({ reasons: ["closed"], next: expect.stringMatching(/^No start/) });
  expect((await f.raw("preflight", "EXA-999", "--json")).exitCode).not.toBe(0);
});

it("covers required planning, exemption, draft, approval and stored pauses", async () => {
  const f = fixture();
  const t = f.card();
  f.db.prepare("UPDATE projects SET planning='required', plan_exemption_policy='lead_or_manager' WHERE id=?").run(f.project.id);
  expect((await f.pre(t.key)).reasons).toContain("plan");
  writeExemption(f.db, t.id, { byThreadId: worker, reason: "Small change", at: new Date().toISOString() });
  expect(await f.pre(t.key)).toMatchObject({ planning: { exempt: true }, reasons: [] });
  const plans = createPlanStore(f.db, f.tasks);
  const author = { kind: "person" as const, threadId: null, name: "Owner" };
  plans.save({ taskId: t.id, op: "replace", baseVersion: 0, body: "# Example\n\nHidden body", summary: "Plan", author });
  expect(await f.pre(t.key)).toMatchObject({ planning: { state: "draft", version: 1, exempt: false } });
  plans.setState(t.id, "approved", author);
  f.db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,until,applied) VALUES('pause',?,'manual','manual',?,'Hidden reason',?,?,1)")
    .run(t.id, worker, new Date().toISOString(), new Date(Date.now()+60_000).toISOString());
  expect(await f.pre(t.key)).toMatchObject({ planning: { state: "approved" }, pauses: ["manual"], reasons: ["paused"] });
});

it("combines reasons, limits predecessor samples and agrees with stored flags", async () => {
  const f = fixture();
  const target = f.card(), stale = f.card("in_progress");
  for (let i = 0; i < 12; i++) f.block(target.id, f.card().id);
  expect((await f.raw("question", "add", target.key, "--kind", "decision", "--prompt", "Pick one?", "--option", "Example")).exitCode).toBe(0);
  const info = await f.pre(target.key);
  expect(info.reasons).toEqual(["dependencies", "owner"]);
  expect(info.predecessors.sample).toHaveLength(10);
  expect(info.predecessors.total).toBe(12);
  const { items } = await f.page();
  const flagged = items.find((r: { key: string }) => r.key === target.key);
  expect(flagged).toMatchObject({ waitingOnOwner: true, unmet: 12 });
  expect(flagged.blockedBy).toHaveLength(10);
  expect(items).toContainEqual(expect.objectContaining({ key: stale.key, stale: ["no_active_thread"] }));
});

it("does not suppress an unread or failed second PR behind a known open one", async () => {
  const f = fixture();
  const task = f.card("in_review");
  const add = (identity: string) => f.db.prepare("INSERT INTO task_pr_links(task_id,identity,payload) VALUES(?,?,?)").run(task.id, identity, "{}");
  const snapshot = (identity: string, error: string | null) =>
    f.db.prepare("INSERT INTO git_pr_snapshots(project_id,identity,payload,error) VALUES(?,?,?,?)").run(f.project.id, identity, '{"state":"open"}', error);
  add("owner/repo#1");
  snapshot("owner/repo#1", null);
  expect((await f.page()).items).toEqual([]);
  add("owner/repo#2");
  const unknown = [{ key: task.key, stale: [], unknown: ["pr_state"] }];
  expect((await f.page()).items).toMatchObject(unknown);
  snapshot("owner/repo#2", "unavailable");
  expect((await f.page()).items).toMatchObject(unknown);
});

it("keeps the cursor across empty pages and rejects bad limits and stale or foreign cursors", async () => {
  const f = fixture();
  const a = f.card(), b = f.card();
  const [first, second] = f.tasks.listTasksPage({ projectId: f.project.id, archive: "active", sort: "manual" }).tasks;
  f.block(second!.id, first!.id);
  const page = await f.page("--limit", "1");
  expect(page).toMatchObject({ scanned: 1, items: [], nextCursor: expect.any(String) });
  expect((await f.raw("attention", "--project", "EXA", "--limit", "1")).stdout).toContain("--cursor " + page.nextCursor);
  expect(await f.page("--limit", "1", "--cursor", page.nextCursor)).toMatchObject({ scanned: 1, items: [{ key: second!.key }], nextCursor: null });
  const other = f.tasks.createProject({ name: "Other", prefix: "OTH", color: "blue" });
  const error = async (...args: string[]) => {
    const r = await f.raw("attention", ...args, "--json");
    expect(r.exitCode).not.toBe(0);
    return JSON.parse(r.stdout).error.code;
  };
  expect(await error("--project", other.id, "--cursor", page.nextCursor)).toBe("cursor_query_mismatch");
  expect(await error("--project", "EXA", "--cursor", "invalid")).toBe("invalid_cursor");
  expect((await f.raw("attention", "--project", "EXA", "--limit", "101")).exitCode).not.toBe(0);
  f.tasks.updateTask(a.id, { title: b.key });
  expect(await error("--project", "EXA", "--cursor", page.nextCursor)).toBe("stale_cursor");
});

it("retains a missing owner observation and never assumes caller identity", async () => {
  const f = fixture();
  const task = f.card();
  const domain = registerHandlers(f.bb, f.store);
  const reads = createSummaries(f.db, f.tasks, { listPauses: domain.listPauses, questionCounts: () => ({ counts: [] }) });
  expect(await reads.preflight(task.id)).toMatchObject({ unknown: ["owner", "caller"], waitingOnOwner: null });
  expect(await reads.attention(f.project.id, 1)).toMatchObject({ items: [{ key: task.key, unknown: ["owner"] }] });
});

/** A card with `predecessors` blockers, one dependent and one related card. With twelve, some were canceled, reopened or done. */
function linked(predecessors: number) {
  const f = fixture();
  f.tasks.updateProject(f.project.id, { statuses: [...DEFAULT_TASK_STATUSES, { id: "shipped", name: "Shipped" }] });
  f.db.prepare("UPDATE projects SET workflow_policy=?, plan_exemption_policy='lead_or_manager' WHERE id=?")
    .run(JSON.stringify({ doneStatus: "shipped" }), f.project.id);
  const target = f.card(), dependent = f.card(), neighbour = f.card();
  const blockers = Array.from({ length: predecessors }, () => f.card());
  for (const blocker of blockers) f.block(target.id, blocker.id);
  f.block(dependent.id, target.id);
  createDependencyStore(f.db, f.tasks).relate(target.id, neighbour.id);
  if (predecessors === 12) {
    const [canceled, reopened, shipped] = blockers;
    f.tasks.updateTask(canceled!.id, { status: "canceled" });
    f.tasks.updateTask(reopened!.id, { status: "shipped" });
    f.tasks.updateTask(reopened!.id, { status: "todo" });
    f.tasks.updateTask(shipped!.id, { status: "shipped" });
  }
  // Required planning comes last: it would refuse the status changes above.
  f.tasks.updateProject(f.project.id, { planning: "required" });
  f.link(target.id, "executor");
  // Linked cards carry their titles, as in `dependency list`; descriptions and other card texts stay out.
  const json = async (...args: string[]) => {
    const result = await f.raw(...args, "--json");
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("Hidden details");
    return JSON.parse(result.stdout);
  };
  const combined = () => json("preflight", target.key, "--with-dependencies");
  return { ...f, json, target, dependent, neighbour, blockers, combined };
}

/** Every statement the host database prepares while `run` executes. */
async function statements(db: ReturnType<typeof fixture>["db"], run: () => Promise<unknown>) {
  const spy = vi.spyOn(db, "prepare");
  try {
    await run();
    return spy.mock.calls.map(([sql]) => sql);
  } finally { spy.mockRestore(); }
}
// The first statement of `dependency list`: one per read of a card's link set.
const linkSetReads = (sql: string[]) => sql.filter(text => text.includes("THEN 'blockedBy'")).length;
const linkStatements = (sql: string[]) => sql.filter(text => /task_dependencies|task_relations/.test(text)).length;

it.each([0, 1, 12])("answers the start check for %i predecessors in one call and one link-set read", async count => {
  const f = linked(count);
  const compare = async () => {
    const list = await f.json("dependency", "list", f.target.key);
    const plain = await f.pre(f.target.key);
    const combined = await f.combined();
    expect(combined.dependencies).toEqual(list);
    const { predecessors: { sample: _sample, drilldown: _drilldown, ...predecessors }, next: _plainNext, ...summary } = plain;
    const { dependencies: _links, next, ...rest } = combined;
    expect(rest).toEqual({ ...summary, predecessors });
    expect(next).not.toContain("dependency list");
    expect(next).not.toContain("preflight");
    return combined;
  };
  const first = await compare();
  expect(first).toMatchObject({
    session: { state: "assigned", role: "executor" }, planning: { mode: "required", exempt: false },
    predecessors: { done: "shipped", total: count, unmet: count === 12 ? 11 : count },
    dependencies: { blocks: [{ key: f.dependent.key }], related: [{ key: f.neighbour.key }] },
  });
  expect(first.reasons).toEqual(count ? ["dependencies", "plan"] : ["plan"]);
  expect(linkSetReads(await statements(f.db, f.combined))).toBe(1);
  const text = (await f.raw("preflight", f.target.key, "--with-dependencies")).stdout;
  expect(text).toContain(`Blocks        ${f.dependent.key} (backlog)`);
  expect(text).toContain(`Related       ${f.neighbour.key} (backlog)`);
  for (const blocker of f.blockers) {
    const status = f.tasks.getTask(blocker.id)!.status;
    expect(text).toContain(`${blocker.key} (${status}) ${status === "shipped" ? "satisfied" : "waiting"}`);
  }
  expect(text).not.toContain("Hidden");
  writeExemption(f.db, f.target.id, { byThreadId: worker, reason: "Small change", at: new Date().toISOString() });
  expect((await f.raw("question", "add", f.target.key, "--kind", "decision", "--prompt", "Pick one?", "--option", "Example")).exitCode).toBe(0);
  f.db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,until,applied) VALUES('pause',?,'manual','manual',?,'Hidden reason',?,?,1)")
    .run(f.target.id, worker, new Date().toISOString(), new Date(Date.now() + 60_000).toISOString());
  expect(await compare()).toMatchObject({ planning: { exempt: true }, waitingOnOwner: true, pauses: ["manual"] });
});

it("reports no readiness for unmet, unknown or unreadable dependencies", async () => {
  const f = linked(12);
  const reads = createSummaries(f.db, f.tasks, registerHandlers(f.bb, f.store));
  const [canceled, reopened, shipped, ...open] = f.blockers;
  f.tasks.updateProject(f.project.id, { planning: "off" });
  expect(f.tasks.getTask(shipped!.id)!.status).toBe("shipped");
  for (const blocker of open) f.tasks.updateTask(blocker.id, { status: "shipped" });
  writeExemption(f.db, f.target.id, { byThreadId: worker, reason: "Small change", at: new Date().toISOString() });
  expect(await f.combined()).toMatchObject({ predecessors: { unmet: 2 }, reasons: ["dependencies"], next: expect.stringMatching(/^Wait/) });
  f.tasks.updateTask(canceled!.id, { status: "shipped" });
  f.tasks.updateTask(reopened!.id, { status: "shipped" });
  expect(await f.combined()).toMatchObject({ predecessors: { unmet: 0 }, reasons: [], unknown: [], next: expect.stringMatching(/^Read/) });
  expect(await reads.context(f.target.id)).toMatchObject({ unknown: ["caller"], next: expect.stringMatching(/^Verify missing/) });
  f.db.prepare("UPDATE task_threads SET role='retired'").run();
  expect((await f.combined()).session).toMatchObject({ role: "retired", inCatalog: false });
  f.db.prepare("UPDATE projects SET workflow_policy=? WHERE id=?").run(JSON.stringify({ doneStatus: null }), f.project.id);
  expect(await f.combined()).toMatchObject({
    predecessors: { done: null, unmet: 12 }, unknown: ["done_status"], next: expect.stringMatching(/^Verify missing/),
  });
  const prepare = f.db.prepare.bind(f.db);
  const spy = vi.spyOn(f.db, "prepare").mockImplementation((sql: string) => {
    if (sql.includes("THEN 'blockedBy'")) throw new Error("link store unavailable");
    return prepare(sql);
  });
  try {
    for (const json of [[], ["--json"]]) {
      const failed = await f.raw("preflight", f.target.key, "--with-dependencies", ...json);
      expect(failed.exitCode).not.toBe(0);
      expect(failed.stdout + failed.stderr).toContain("link store unavailable");
      expect(failed.stdout).not.toMatch(/reasons|Reasons|predecessors|Predecessors/);
    }
  } finally { spy.mockRestore(); }
});

it("writes nothing and calls no SDK for the combined read", async () => {
  const f = linked(1);
  const counters = () => [
    f.db.prepare<[], { n: number }>("SELECT total_changes() AS n").get()!.n,
    f.harness.realtimeSignals.length, f.harness.sdk.calls.length,
  ];
  const before = counters();
  await f.combined();
  await f.raw("preflight", f.target.key, "--with-dependencies");
  expect(counters()).toEqual(before);
});

it("compares the two-command start check with the combined call on the same cards", async () => {
  const rows: Record<string, unknown>[] = [];
  for (const count of [0, 1, 12]) {
    const f = linked(count);
    for (const json of [[], ["--json"]]) {
      const measure = async (commands: string[][]) => {
        let bytes = 0;
        const sql = await statements(f.db, async () => {
          for (const argv of commands) {
            const result = await f.raw(...argv, ...json);
            expect(result.exitCode, result.stderr).toBe(0);
            bytes += Buffer.byteLength(result.stdout);
          }
        });
        return { launches: commands.length, linkSetReads: linkSetReads(sql), linkStatements: linkStatements(sql), bytes };
      };
      const before = await measure([["dependency", "list", f.target.key], ["preflight", f.target.key]]);
      const after = await measure([["preflight", f.target.key, "--with-dependencies"]]);
      expect([before.launches, before.linkSetReads, after.launches, after.linkSetReads]).toEqual([2, 2, 1, 1]);
      rows.push({ predecessors: count, format: json.length ? "json" : "text", before, after });
    }
  }
  console.info(rows.map(row => JSON.stringify(row)).join("\n"));
});
