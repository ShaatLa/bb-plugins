import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it } from "vitest";
import { createStore, registerHandlers, registerTasksApi } from "./api";
import { registerTasksCli } from "./cli/index";
import { DEFAULT_TASK_STATUSES } from "./shared/statuses";
import { createPlanStore } from "./plans/store";

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.dispose(); });

type Row = Record<string, unknown>;
const bytesOf = (row: Row, ...columns: string[]) =>
  columns.reduce((sum, column) => sum + (typeof row[column] === "string" ? Buffer.byteLength(row[column] as string) : 0), 0);

/** A host whose database records every executed statement with the rows it handed to JS. */
function fixture() {
  const host = createFakePluginHost({ pluginId: "work-board" });
  hosts.push(host);
  const { bb, harness } = host;
  const executed: { sql: string; rows: Row[] }[] = [];
  const db = bb.storage.database();
  const prepare = db.prepare.bind(db);
  // Installed before the store prepares its statements.
  db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    const { all, get, run } = statement;
    statement.all = ((...args: unknown[]) => { const rows = all.apply(statement, args as []) as Row[]; executed.push({ sql, rows }); return rows; }) as typeof statement.all;
    statement.get = ((...args: unknown[]) => { const row = get.apply(statement, args as []) as Row | undefined; executed.push({ sql, rows: row ? [row] : [] }); return row; }) as typeof statement.get;
    statement.run = ((...args: unknown[]) => { executed.push({ sql, rows: [] }); return run.apply(statement, args as []); }) as typeof statement.run;
    return statement;
  }) as typeof db.prepare;
  const store = createStore(bb);
  registerTasksApi(bb, store);
  registerTasksCli(bb, store, { name: "Work Board", version: "test" });
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const measure = async <T>(action: () => T | Promise<T>) => {
    executed.length = 0;
    const result = await action();
    const seen = [...executed];
    return { result, queries: seen.length, rows: seen.flatMap(entry => entry.rows), seen };
  };
  return { bb, harness, db, store, project, measure };
}

it("preflight reads the full card row once", async () => {
  const f = fixture();
  const card = f.store.tasks.createTask({ projectId: f.project.id, title: "Example card", description: "d".repeat(4096) });
  f.db.prepare("UPDATE tasks SET progress_note=? WHERE id=?").run("n".repeat(1024), card.id);
  for (const address of [card.key, card.id]) {
    const { result, queries, rows } = await f.measure(() => f.harness.runCli(["preflight", address, "--json"]));
    expect(result.exitCode, result.stderr).toBe(0);
    const full = rows.filter(row => row.id === card.id && row.description).length;
    const bytes = rows.reduce((sum, row) => sum + bytesOf(row, "description", "progress_note", "progressNote"), 0);
    console.info(`part1 ${address === card.id ? "id" : "key"}: fullRows=${full} bytes=${bytes} queries=${queries} stdout=${Buffer.byteLength(result.stdout!)}`);
    expect.soft(full).toBe(1);
    expect.soft(bytes).toBe(5120);
    expect.soft(queries).toBeLessThanOrEqual(14);
  }
});

it("preflight keeps the former key of a moved card and refuses a missing one", async () => {
  const f = fixture();
  const card = f.store.tasks.createTask({ projectId: f.project.id, title: "Example card", description: "d".repeat(4096) });
  const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "red" });
  f.store.tasks.moveTaskToProject(card.id, other.id);
  const { result, rows } = await f.measure(() => f.harness.runCli(["preflight", card.key, "--json"]));
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout!).key).toBe("OTH-1");
  expect(rows.filter(row => row.id === card.id && row.description)).toHaveLength(1);
  for (const address of ["EXA-999", "0".repeat(26)]) {
    const missing = await f.harness.runCli(["preflight", address, "--json"]);
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stdout! + missing.stderr!).toContain("task_not_found");
  }
});

it.each([1, 2, 3])("the version overview of a plan with %i versions reads no plan text", async count => {
  const f = fixture();
  f.db.prepare("UPDATE projects SET planning='optional' WHERE id=?").run(f.project.id);
  const card = f.store.tasks.createTask({ projectId: f.project.id, title: "Example card" });
  const api = registerHandlers(f.bb, f.store);
  const text = (version: number) => String(version).repeat(16384);
  expect(await api.listTaskPlanVersions({ taskId: card.id })).toMatchObject({ plan: null, versions: [], paused: false });
  expect(await api.getTaskPlan({ taskId: card.id })).toEqual({ plan: null });
  for (let version = 1; version <= count; version++)
    await api.saveTaskPlan({ taskId: card.id, op: "replace", baseVersion: version - 1, body: text(version), summary: `v${version}`, author: { kind: "person", threadId: null, name: "Owner" } });
  const planBytes = (seen: { sql: string; rows: Row[] }[]) => seen.filter(entry => /task_plan/.test(entry.sql))
    .flatMap(entry => entry.rows).reduce((sum, row) => sum + bytesOf(row, "body", "recap_body", "recap_ack_body"), 0);

  const overview = await f.measure(() => api.listTaskPlanVersions({ taskId: card.id }));
  const current = await f.measure(() => api.getTaskPlan({ taskId: card.id }));
  const first = await f.measure(() => api.getTaskPlan({ taskId: card.id, version: 1 }));
  console.info(`part2 ${count} versions: overview bytes=${planBytes(overview.seen)} queries=${overview.queries}; current bytes=${planBytes(current.seen)}; v1 bytes=${planBytes(first.seen)}`);

  expect(overview.result.versions.map(row => [row.version, row.summary, "body" in row])).toEqual(Array.from({ length: count }, (_, i) => [i + 1, `v${i + 1}`, false]));
  // The same metadata as the full read the export takes, without the bodies.
  const captured = createPlanStore(f.db, f.store.tasks).capture(card.id)!;
  expect(overview.result.versions).toEqual(captured.versions.map(({ body: _body, ...version }) => version));
  expect(overview.result.plan).toMatchObject({ version: count, state: "draft", updatedAt: captured.updatedAt, updatedBy: captured.updatedBy });
  const { requested: _requested, noteCounts, paused, ...head } = current.result.plan!;
  expect(head).toEqual(overview.result.plan);
  expect([noteCounts, paused]).toEqual([overview.result.noteCounts, overview.result.paused]);
  expect(current.result.plan!.requested.body).toBe(text(count));
  expect(first.result.plan!.requested.body).toBe(text(1));
  expect((await api.diffTaskPlan({ taskId: card.id, from: 1, to: count })).to).toBe(count);
  expect.soft(planBytes(overview.seen)).toBe(0);
  expect.soft(planBytes(current.seen)).toBe(16384);
  expect.soft(planBytes(first.seen)).toBe(16384);
});

it("a rename costs the same for any number of cards and writes only the project", async () => {
  const measured: Record<string, number[]> = { active: [], archived: [] };
  for (const size of [10, 100, 500]) {
    const f = fixture();
    const api = registerHandlers(f.bb, f.store);
    const cards = Array.from({ length: size }, () => f.store.tasks.createTask({ projectId: f.project.id, title: "Example card", description: "d".repeat(64) }));
    const changes = () => f.db.prepare<[], { n: number }>("SELECT total_changes() AS n").get()!.n;
    const rename = async (scenario: "active" | "archived", name: string) => {
      const before = changes();
      const { result, queries, rows } = await f.measure(() => api.updateProject({ projectId: f.project.id, name }));
      const bodies = rows.filter(row => "description" in row).length;
      console.info(`part3 ${scenario} ${size} cards: queries=${queries} cardBodies=${bodies}`);
      expect(result.project.name).toBe(name);
      expect(f.store.tasks.getProject(f.project.id)!.name).toBe(name);
      expect.soft(bodies).toBe(0);
      // One row changed: the project's.
      expect.soft(changes() - before).toBe(1);
      measured[scenario]!.push(queries);
    };
    await rename("active", "Renamed");
    f.db.prepare("UPDATE tasks SET archived_at=? WHERE project_id=?").run(new Date().toISOString(), f.project.id);
    f.store.tasks.updateProject(f.project.id, { planning: "optional" });
    await rename("archived", "Renamed again");
  }
  for (const counts of Object.values(measured)) expect.soft(new Set(counts).size).toBe(1);
}, 60_000);

it("a rename keeps its errors and notice, and a status change sent with it keeps its checks", async () => {
  const f = fixture();
  const api = registerHandlers(f.bb, f.store);
  const card = f.store.tasks.createTask({ projectId: f.project.id, title: "Example card", status: "todo" });
  const rename = (input: Record<string, unknown>) => () => api.updateProject({ projectId: f.project.id, ...input } as never);
  expect(rename({ name: "  " })).toThrow("Project name");
  expect(rename({ name: `ghp_${"a".repeat(36)}` })).toThrow(/secret/i);
  expect(() => api.updateProject({ projectId: "missing", name: "Renamed" })).toThrow("Project not found");
  const signals = f.harness.realtimeSignals.length;
  rename({ name: " Renamed " })();
  expect(f.harness.realtimeSignals.slice(signals).map(signal => signal.channel)).toEqual(["projects:changed"]);
  expect((await f.harness.runCli(["project", "update", "EXA", "--name", "From the CLI"])).stdout).toContain("From the CLI");
  const without = f.store.tasks.getProject(f.project.id)!;
  const statuses = (without.statuses ?? DEFAULT_TASK_STATUSES).filter(status => status.id !== "todo");
  expect(rename({ name: "Refused", statuses })).toThrow();
  expect(f.store.tasks.getProject(f.project.id)!.name).toBe("From the CLI");
  rename({ name: "Moved", statuses, statusMoves: { todo: "backlog" }, authorName: "You" })();
  expect(f.store.tasks.getTask(card.id)!.status).toBe("backlog");
});
