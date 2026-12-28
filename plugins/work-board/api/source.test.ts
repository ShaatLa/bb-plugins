import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../server";
import { createStore } from "../api";
import { BASELINE_VERSION } from "../db/baseline";
import { MIGRATIONS } from "../db/schema";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

const FIRST = { kind: "plugin", pluginId: "example-source" } as const;
const OTHER = { kind: "plugin", pluginId: "other-plugin" } as const;
const CLIENT = { kind: "client" } as const;
const SOURCE = { label: "Support · Thread #42", url: "https://example.com/threads/42" };
const NEXT = { label: "Support · Thread #43", url: "https://example.com/threads/43?m=1#reply" };

function host() {
  const created = createFakePluginHost({ pluginId: "work-board" });
  cleanups.push(() => created.harness.dispose());
  return created;
}

async function setup() {
  const { bb, harness } = host();
  await plugin(bb);
  const db = bb.storage.database();
  const call = (method: string, input: unknown, caller?: unknown) =>
    harness.callRpc(method, input, caller ? { experimental_caller: caller } as never : undefined) as Promise<any>;
  expect((await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"])).exitCode).toBe(0);
  const projectId = (db.prepare("SELECT id FROM projects WHERE prefix='EXA'").get() as { id: string }).id;
  const create = (extra: Record<string, unknown> = {}, caller: unknown = FIRST) =>
    call("createTask", { projectId, title: "Example card", ...extra }, caller);
  const read = async (taskId: string) => (await call("getTask", { taskId })).task;
  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;
  return { bb, harness, db, call, projectId, create, read, count };
}

describe("card source", () => {
  it("keeps the source a plugin gave apart from the description, in every card read", async () => {
    const f = await setup();
    const { task } = await f.create({ source: SOURCE, description: "Discussion: https://example.com/threads/42" });
    expect(task.source).toEqual(SOURCE);
    const rewritten = await f.call("updateTask", { taskId: task.id, description: "Rewritten for the work" });
    expect(rewritten.task.source).toEqual(SOURCE);
    expect(await f.read(task.id)).toMatchObject({ description: "Rewritten for the work", source: SOURCE });
    expect((await f.call("getTaskByKey", { taskKey: task.key })).task.source).toEqual(SOURCE);
    expect((await f.call("listTasks", { projectId: f.projectId })).tasks[0].source).toEqual(SOURCE);
    expect((await f.create()).task).not.toHaveProperty("source");
  });

  it("takes a source only from a plugin", async () => {
    const f = await setup();
    for (const caller of [undefined, CLIENT]) {
      const refused = await f.call("createTask", { projectId: f.projectId, title: "Example card", source: SOURCE }, caller);
      expect(refused).toMatchObject({ ok: false, error: { code: "task_source_refused" } });
    }
    expect(f.count()).toBe(0);
  });

  it.each([
    ["a blank label", { ...SOURCE, label: "  " }],
    ["a label of two lines", { ...SOURCE, label: "first\nsecond" }],
    ["a long label", { ...SOURCE, label: "x".repeat(121) }],
    ["an http link", { ...SOURCE, url: "http://example.com/threads/42" }],
    ["a script link", { ...SOURCE, url: "javascript:alert(1)" }],
    ["a link without slashes", { ...SOURCE, url: "https:example.com" }],
    ["a link with a space", { ...SOURCE, url: "https://example.com/a b" }],
    ["a long link", { ...SOURCE, url: `https://example.com/${"x".repeat(2048)}` }],
  ])("refuses %s", async (_name, source) => {
    const f = await setup();
    await expect(f.create({ source })).rejects.toThrow();
    const { task } = await f.create();
    await expect(f.call("updateTask", { taskId: task.id, source }, FIRST)).rejects.toThrow();
    expect(await f.read(task.id)).not.toHaveProperty("source");
  });

  it("refuses a credential in the label or the link", async () => {
    const f = await setup();
    const token = `ghp_${"a1B2".repeat(9)}`;
    for (const source of [{ ...SOURCE, label: token }, { ...SOURCE, url: `https://example.com/?t=${token}` }]) {
      expect(await f.create({ source })).toMatchObject({ ok: false, error: { code: "secret_detected" } });
    }
    expect(f.count()).toBe(0);
  });

  it("lets the creating plugin set the source later, and nobody else", async () => {
    const f = await setup();
    const { task } = await f.create();
    const byHand = (await f.create({}, CLIENT)).task;
    for (const caller of [undefined, CLIENT, OTHER]) {
      const refused = await f.call("updateTask", { taskId: task.id, title: "Renamed", source: SOURCE }, caller);
      expect(refused).toMatchObject({ ok: false, error: { code: "task_source_refused" } });
    }
    expect(await f.read(task.id)).toMatchObject({ title: "Example card" });
    expect(await f.call("updateTask", { taskId: byHand.id, source: SOURCE }, FIRST)).toMatchObject({ ok: false, error: { code: "task_source_refused" } });
    expect((await f.call("updateTask", { taskId: task.id, source: SOURCE }, FIRST)).task.source).toEqual(SOURCE);
    expect((await f.call("updateTask", { taskId: task.id, source: NEXT }, FIRST)).task.source).toEqual(NEXT);
  });

  it("knows the creator of a card a plugin made before sources existed", async () => {
    const { bb } = host();
    const before = createStore(bb);
    const project = before.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const db = bb.storage.database();
    // As the previous release left it: no sources table, and only the creation note names the plugin.
    const made = before.tasks.createTask({ projectId: project.id, title: "Made by a plugin" });
    const unnamed = before.tasks.createTask({ projectId: project.id, title: "Made without a note" });
    before.tasks.createComment({ taskId: made.id, kind: "system", authorName: "plugin:example-source", body: 'Definition of done created by plugin:example-source: ["Done"]' });
    before.tasks.createComment({ taskId: unnamed.id, kind: "system", authorName: "Work Board", body: 'Definition of done created by Work Board: ["Done"]' });
    const added = MIGRATIONS.findIndex((migration) => typeof migration === "string" && migration.includes("CREATE TABLE task_sources"));
    db.exec("DROP TABLE task_sources");
    db.prepare("DELETE FROM schema_version WHERE version=?").run(BASELINE_VERSION + added + 1);

    const store = createStore(bb);
    expect(db.prepare("SELECT task_id, label, url, creator_plugin_id FROM task_sources").all())
      .toEqual([{ task_id: made.id, label: null, url: null, creator_plugin_id: "example-source" }]);
    expect(store.tasks.listTaskSources([made.id])).toEqual(new Map());
    expect(() => store.tasks.updateTask(made.id, { source: SOURCE, updaterPluginId: "other-plugin" })).toThrow("Only the plugin that created this card");
    expect(() => store.tasks.updateTask(unnamed.id, { source: SOURCE, updaterPluginId: "example-source" })).toThrow("Only the plugin that created this card");
    store.tasks.updateTask(made.id, { source: SOURCE, updaterPluginId: "example-source" });
    expect(store.tasks.listTaskSources([made.id])).toEqual(new Map([[made.id, SOURCE]]));
  });

  it("prints the source in every form of show, and nothing for a card without one", async () => {
    const f = await setup();
    const sourced = (await f.create({ source: SOURCE })).task;
    const plain = (await f.create()).task;
    for (const flags of [[], ["--brief"]]) {
      const text = await f.harness.runCli(["show", sourced.key, ...flags]);
      expect(text.stdout).toContain(`${SOURCE.label} · ${SOURCE.url}`);
      expect((await f.harness.runCli(["show", plain.key, ...flags])).stdout).not.toMatch(/^Source\b/m);
      const json = await f.harness.runCli(["show", sourced.key, "--json", ...flags]);
      expect(JSON.parse(json.stdout!).task.source).toEqual(SOURCE);
      const none = await f.harness.runCli(["show", plain.key, "--json", ...flags]);
      expect(JSON.parse(none.stdout!).task).not.toHaveProperty("source");
    }
  });
});
