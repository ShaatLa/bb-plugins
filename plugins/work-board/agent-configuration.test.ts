import { readFileSync } from "node:fs";
import { createFakePluginHost, makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { createStore } from "./api";
import { CREATE_FROM_SOURCE_TOOL } from "./created-cards/tools";
import plugin from "./server";
import { DEFAULT_SESSION_ROLES, writeCatalog } from "./session-roles/catalog";
import { STAFFING_TOOL } from "./staffing";

const worker = "thr_example";
const projectId = "proj_example";
async function fixture() {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", agentSkillIds: ["work-board"] });
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId }));
  harness.sdk.stub("threads.queuedMessages.list", async () => []);
  harness.sdk.stub("threads.send", async () => undefined);
  await plugin(bb);
  const db = bb.storage.database();
  const { tasks } = createStore(bb);
  const cli = async (...argv: string[]) => {
    const result = await harness.runCli(argv);
    expect(result, result.stderr).toMatchObject({ exitCode: 0 });
  };
  await cli("project", "create", "--name", "Example", "--prefix", "EXA");
  await cli("create", "--project", "EXA", "--title", "Source");
  await cli("create", "--project", "EXA", "--title", "Other");
  db.prepare("UPDATE projects SET linked_bb_project_id=? WHERE prefix='EXA'").run(projectId);
  const task = tasks.getTaskByKey("EXA-1")!;
  db.prepare("INSERT INTO attention_manager(tracker_id,manager,changed_at) VALUES (?,?,?)").run(task.projectId, "thr_manager", new Date().toISOString());
  const role = async (role: string, key = task.key) => {
    const taskId = tasks.getTaskByKey(key)!.id;
    const link = tasks.listTaskThreads(taskId).find(t => t.threadId === worker)!;
    await harness.callRpc("updateTaskThreadRole", { taskId, threadId: worker, role, expected: { role: link.role, historicalLead: !!link.historicalLead } });
  };
  const catalog = async (thread = worker, project = projectId) => {
    const ctx = makePluginAgentConfigurationContext();
    ctx.thread.id = thread;
    ctx.project.id = project;
    const { skills, tools } = await harness.resolveAgentConfiguration(ctx);
    expect(skills).toEqual(["work-board"]);
    const registered = harness.registrations.agentTools;
    expect(tools.map(t => t.name).sort()).toEqual(registered.map(t => t.name).sort());
    // Drop documentation strings only. Keep the create tool's actual description field.
    const constraints = (schema: unknown) => JSON.parse(JSON.stringify(schema, (key, v) =>
      key === "description" && typeof v === "string" ? undefined : v));
    for (const t of tools) {
      const original = registered.find(r => r.name === t.name)!;
      expect(t.description).toEqual(original.description);
      expect(constraints(t.inputSchema)).toEqual(constraints(original.inputSchema));
    }
    return tools;
  };
  return { harness, cli, role, catalog, db, trackerId: task.projectId };
}

it("retains the complete skill and catalog across assignments, including a provider that never refreshes", async () => {
  const { harness, cli, role, catalog, trackerId } = await fixture();
  try {
    const initial = await catalog();
    expect(await catalog(worker, "proj_unlinked")).toEqual(initial);
    const schema = (tools: typeof initial, name: string) => tools.find(t => t.name === name)!.inputSchema;
    const manager = await catalog("thr_manager");
    expect(schema(manager, STAFFING_TOOL)).not.toEqual(schema(initial, STAFFING_TOOL));
    await cli("attach", "EXA-1", "--thread", worker);
    expect(await catalog()).toEqual(initial);
    await role("executor");
    const compact = await catalog();
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(initial).length);
    await harness.callRpc("updateProject", { projectId: trackerId, dodEnabled: "on" });
    expect(schema(compact, CREATE_FROM_SOURCE_TOOL)).toMatchObject({
      properties: { dodItems: { description: expect.stringMatching(/dodEnabled.*1–10/) } },
    });
    const create = (tools: typeof initial, title: string, dodItems?: string[]) => {
      const tool = tools.find(t => t.name === CREATE_FROM_SOURCE_TOOL)!;
      const args = { title, ...(dodItems ? { dodItems } : {}), sourceKey: "EXA-1", requestId: "request-" + title };
      expect(tool.inputSchema).toMatchObject({ properties: { sourceKey: {}, title: {}, requestId: {} } });
      const parsed = tool.parse(args);
      if (!parsed.ok) throw new Error(parsed.error);
      return tool.execute(parsed.value, { threadId: worker, projectId, signal: new AbortController().signal });
    };
    expect(await create(compact, "first", ["Check the result"])).toMatchObject({ isError: true });
    await role("lead");
    expect(await create(compact, "missing")).toMatchObject({ isError: true });
    expect(await create(compact, "first", ["Check the result"])).toContain("Created EXA-3");
    expect(await create(initial, "second", ["Check the result"])).toContain("Created EXA-4");
    const lead = await catalog();
    expect(schema(lead, CREATE_FROM_SOURCE_TOOL)).toEqual(schema(initial, CREATE_FROM_SOURCE_TOOL));
    expect(schema(lead, CREATE_FROM_SOURCE_TOOL)).not.toEqual(schema(compact, CREATE_FROM_SOURCE_TOOL));
    await cli("attach", "EXA-2", "--thread", worker);
    await role("planner", "EXA-2");
    expect(await catalog()).toEqual(initial);
  } finally { await harness.dispose(); }
});

it("uses full guidance for retired roles and full staffing details for active planners", async () => {
  const { harness, cli, role, catalog, db, trackerId } = await fixture();
  try {
    const full = await catalog();
    await cli("attach", "EXA-1", "--thread", worker);
    await role("executor");
    expect(await catalog()).not.toEqual(full);
    writeCatalog(db, trackerId, DEFAULT_SESSION_ROLES.filter(r => r.key !== "executor"), 0);
    expect(await catalog()).toEqual(full);
    await role("planner");
    const planner = await catalog();
    expect(planner).not.toEqual(full);
    expect(planner.find(t => t.name === STAFFING_TOOL)).toEqual(full.find(t => t.name === STAFFING_TOOL));
  } finally { await harness.dispose(); }
});

it("keeps required workflows and reachable topic references in the entry skill", () => {
  const read = (file: string) => readFileSync(new URL("./skills/work-board/" + file, import.meta.url), "utf8");
  const entry = read("SKILL.md");
  for (const text of ["dependency list", "show KEY --brief", "plan submit", "question add", "dod show", "detach KEY", "/plugins/work-board/work-board/task/"]) {
    expect(entry).toContain(text);
  }
  const links = Array.from(entry.matchAll(/\]\((references\/[\w-]+\.md)\)/g), match => match[1]);
  expect(links).toEqual(expect.arrayContaining(["references/tasks.md", "references/questions.md", "references/dod.md"]));
  for (const file of links) expect(read(file).trim()).not.toBe("");
  expect(read("references/tasks.md")).toContain("comment list");
});
