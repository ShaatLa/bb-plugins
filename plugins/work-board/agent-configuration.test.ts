import { readFileSync } from "node:fs";
import { createFakePluginHost, makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { createStore } from "./api";
import { CREATE_FROM_SOURCE_TOOL } from "./created-cards/tools";
import plugin from "./server";
import { insertOracleHistory } from "./db/oracle-routes";
import { DEFAULT_SESSION_ROLES, writeCatalog } from "./session-roles/catalog";

const worker = "thr_example";
const projectId = "proj_example";
async function fixture() {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", agentSkillIds: ["work-board", "work-board-oracle"] });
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
  const catalog = async (thread = worker, project = projectId, review = thread !== "thr_manager") => {
    const ctx = makePluginAgentConfigurationContext();
    ctx.thread.id = thread;
    ctx.project.id = project;
    const { skills, tools } = await harness.resolveAgentConfiguration(ctx);
    expect(skills).toEqual(["work-board"]);
    const registered = harness.registrations.agentTools;
    expect(tools.map(t => t.name).sort()).toEqual(registered.map(t => t.name).filter(name => review || name !== "work_board_review").sort());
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
  return { harness, cli, role, catalog, db, trackerId: task.projectId, taskId: task.id };
}

it("retains the complete skill and catalog across assignments, including a provider that never refreshes", async () => {
  const { harness, cli, role, catalog, trackerId } = await fixture();
  try {
    const initial = await catalog();
    expect(await catalog(worker, "proj_unlinked")).toEqual(initial);
    const schema = (tools: typeof initial, name: string) => tools.find(t => t.name === name)!.inputSchema;
    const manager = await catalog("thr_manager");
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
    const lead = await catalog(worker, projectId, false);
    expect(schema(lead, CREATE_FROM_SOURCE_TOOL)).toEqual(schema(initial, CREATE_FROM_SOURCE_TOOL));
    expect(schema(lead, CREATE_FROM_SOURCE_TOOL)).not.toEqual(schema(compact, CREATE_FROM_SOURCE_TOOL));
    await cli("attach", "EXA-2", "--thread", worker);
    await role("planner", "EXA-2");
    expect(await catalog()).toEqual(initial);
  } finally { await harness.dispose(); }
});

it("uses full guidance for retired roles and compact guidance for active planners", async () => {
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
  } finally { await harness.dispose(); }
});

it.each([["critic", true], ["review", true], ["reviewer", true], ["executor", true], ["lead", false], ["planner", true]] as const)("lists the review tool for a %s session: %s", async (name, listed) => {
  const { harness, cli, role, catalog, db, trackerId } = await fixture();
  try {
    writeCatalog(db, trackerId, [...DEFAULT_SESSION_ROLES, { key: "review", label: "Review" }, { key: "reviewer", label: "Reviewer" }], 0);
    await cli("attach", "EXA-1", "--thread", worker);
    await role(name);
    expect((await catalog(worker, projectId, listed)).some(t => t.name === "work_board_review")).toBe(listed);
  } finally { await harness.dispose(); }
});

it("publishes and executes typed DoD authorizations through the resolved catalog", async () => {
  const { harness, catalog, trackerId, db } = await fixture();
  try {
    await harness.callRpc("updateProject", { projectId: trackerId, dodEnabled: "on" });
    const created = await harness.runCli(["create", "--project", "EXA", "--title", "Enrolled", "--dod-item", "First", "--json"]);
    expect(created.exitCode).toBe(0);
    const task = JSON.parse(created.stdout).task;
    const read = async () => (await harness.callRpc("dodShow", { key: task.key }) as any).dod.items;
    const id = (await read())[0].id;
    const registered = harness.registrations.agentTools.find(t => t.name === "work_board_authorize_dod")!;
    const resolved = (await catalog("thr_manager")).find(t => t.name === registered.name)!;
    for (const tool of [registered, resolved]) expect(tool.inputSchema).toMatchObject({ properties: {
      kind: { enum: ["change", "check", "override", "setting"] }, key: { type: "string" },
      id: { type: "string" }, checked: { type: "boolean" }, detail: { type: "string" },
      target: { type: "string" }, reason: { type: "string" }, projectId: { type: "string" }, enabled: { type: "boolean" },
      change: { properties: { operation: { enum: ["add", "edit", "remove", "reorder"] }, text: { type: "string" }, id: { type: "string" }, ids: { type: "array", items: { type: "string" } } } },
    } });
    const invoke = async (input: unknown) => {
      const parsed = resolved.parse(input);
      if (!parsed.ok) throw new Error(parsed.error);
      return resolved.execute(parsed.value, { threadId: "thr_manager", projectId, signal: new AbortController().signal });
    };
    const count = () => (db.prepare("SELECT count(*) n FROM session_role_grants").get() as { n: number }).n;
    const before = count();
    expect(resolved.parse({ kind: "check", key: task.key, id, checked: "true", detail: "https://example.com" }).ok).toBe(false);
    expect(resolved.parse({ kind: "change", key: task.key, change: '{"operation":"add","text":"Second"}' }).ok).toBe(false);
    expect(await invoke({ kind: "check", key: task.key, id, checked: true, detail: "https://example.com", reason: "wrong kind" })).toMatchObject({ isError: true });
    expect(count()).toBe(before);
    const grant = (result: unknown) => {
      const ref = /wbsr_[\w-]+/.exec(String(result))?.[0];
      expect(ref).toBeTruthy();
      return ref!;
    };
    const check = grant(await invoke({ kind: "check", key: task.key, id, checked: true, detail: "https://example.com" }));
    expect((await harness.runCli(["dod", "check", task.key, "--id", id, "--evidence", "https://example.com", "--authorization", check])).exitCode).toBe(0);
    expect((await read())[0].checked).toBe(true);
    const add = grant(await invoke({ kind: "change", key: task.key, change: { operation: "add", text: "Second" } }));
    expect((await harness.runCli(["dod", "add", task.key, "--text", "Second", "--authorization", add])).exitCode).toBe(0);
    expect((await read()).map((item: any) => item.text)).toEqual(["First", "Second"]);
  } finally { await harness.dispose(); }
});

it.each(["decision", "ui"] as const)("offers a card's own %s Oracle one tool and its short skill once it is recorded", async audience => {
  const { harness, catalog, db, taskId } = await fixture();
  try {
    const thread = "thr_oracle";
    const full = await catalog(thread);
    insertOracleHistory(db, thread, taskId, new Date().toISOString(), audience);
    const ctx = makePluginAgentConfigurationContext();
    ctx.thread.id = thread;
    ctx.project.id = "proj_oracle";
    const { skills, tools } = await harness.resolveAgentConfiguration(ctx);
    expect(skills).toEqual(["work-board-oracle"]);
    const registered = harness.registrations.agentTools.find(t => t.name === "work_board_answer_oracle_question")!;
    expect(tools.map(t => t.name)).toEqual([registered.name]);
    expect(tools[0]!.inputSchema).toEqual(registered.inputSchema);
    expect(await catalog("thr_other")).toEqual(full);
  } finally { await harness.dispose(); }
});

it.each([["", "Oracle"], ["ui_", "UI Oracle"]])("offers a starting card Oracle its one tool before any history row: %ssession_type", async (prefix, name) => {
  const { harness, catalog, db, trackerId } = await fixture();
  try {
    const full = await catalog("thr_oracle", "proj_oracle");
    db.prepare(`INSERT INTO oracle_settings (tracker_id, ${prefix}session_type, ${prefix}card_project_id) VALUES (?, 'card', ?)`).run(trackerId, "proj_oracle");
    const offered = async (title: string, project = "proj_oracle") => {
      const ctx = makePluginAgentConfigurationContext();
      ctx.thread.id = "thr_oracle";
      ctx.thread.title = title;
      ctx.project.id = project;
      return (await harness.resolveAgentConfiguration(ctx)).tools.map(t => t.name);
    };
    expect(await offered(`${name} · EXA-1`)).toEqual(["work_board_answer_oracle_question"]);
    expect(await offered("Notes on EXA-1")).toHaveLength(full.length);
    expect(await offered(`${name} · EXA-1`, "proj_other")).toHaveLength(full.length);
  } finally { await harness.dispose(); }
});

it.each(["", "ui_"])("keeps the full set for a former card Oracle that the settings name in %sthread_id", async prefix => {
  const { harness, catalog, db, taskId, trackerId } = await fixture();
  try {
    const thread = "thr_oracle";
    const full = await catalog(thread);
    insertOracleHistory(db, thread, taskId, new Date().toISOString(), "decision");
    db.prepare(`INSERT INTO oracle_settings (tracker_id, ${prefix}bb_project_id, ${prefix}thread_id) VALUES (?, ?, ?)`).run(trackerId, "proj_oracle", thread);
    expect(await catalog(thread)).toEqual(full);
  } finally { await harness.dispose(); }
});

it("keeps the full set for a permanent Oracle", async () => {
  const { harness, catalog, db, trackerId } = await fixture();
  try {
    const full = await catalog("thr_oracle");
    db.prepare("INSERT INTO oracle_settings (tracker_id, bb_project_id, thread_id, ui_bb_project_id, ui_thread_id) VALUES (?, ?, ?, ?, ?)")
      .run(trackerId, "proj_oracle", "thr_oracle", "proj_oracle", "thr_ui_oracle");
    expect(await catalog("thr_oracle")).toEqual(full);
    expect(await catalog("thr_ui_oracle")).toEqual(full);
  } finally { await harness.dispose(); }
});

it("names the card Oracle skill after its folder and keeps its description readable as YAML", () => {
  const skill = readFileSync(new URL("./skills/work-board-oracle/SKILL.md", import.meta.url), "utf8");
  const frontmatter = /^---\nname: work-board-oracle\ndescription: "([^"\\\n]+)"\n---\n/.exec(skill);
  expect(frontmatter).not.toBeNull();
});

it("registers the Oracle answer tool and rejects an unassigned caller", async () => {
  const { harness, catalog } = await fixture();
  try {
    const registered = harness.registrations.agentTools.find(t => t.name === "work_board_answer_oracle_question");
    expect(registered).toBeDefined();
    const tool = (await catalog()).find(t => t.name === "work_board_answer_oracle_question")!;
    const parsed = tool.parse({ cardId: "example-card", questionId: "example-question", revision: 1, answerText: "Answer" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(await tool.execute(parsed.value, { threadId: worker, projectId, signal: new AbortController().signal })).toMatchObject({ isError: true });
  } finally { await harness.dispose(); }
});

it("keeps required workflows and reachable topic references in the entry skill", () => {
  const read = (file: string) => readFileSync(new URL("./skills/work-board/" + file, import.meta.url), "utf8");
  const entry = read("SKILL.md");
  for (const text of ["dependency list", "preflight KEY", "show KEY --brief", "plan submit", "question add", "dod show", "detach KEY", "/plugins/work-board/work-board/task/"]) {
    expect(entry).toContain(text);
  }
  const links = Array.from(entry.matchAll(/\]\((references\/[\w-]+\.md)\)/g), match => match[1]);
  expect(links).toEqual(expect.arrayContaining(["references/tasks.md", "references/questions.md", "references/dod.md"]));
  for (const file of links) expect(read(file).trim()).not.toBe("");
  expect(read("references/tasks.md")).toContain("comment list");
});
