import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import plugin from "../server";
import { createStore } from "../api";
import { captureProject } from "../archive/storage";
import { setReportGuidance } from "./report-notifications";

it("stages, discovers, validates and removes guidance independently of routes", async () => {
  const {bb, harness} = createFakePluginHost({pluginId: "work-board"});
  try {
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    const projectId = bb.storage.database().prepare<[], {id: string}>("SELECT id FROM projects WHERE prefix='EXA'").get()!.id;
    const set = (key: string, value: unknown) => harness.callRpc("config.set", {projectId, key, value});
    const list = async () => (await harness.callRpc("listReportTypes", {projectId}) as {types: Array<{kind: string; when: string | null; action: string | null}>}).types;
    expect((await list()).find(t => t.kind === "ready")?.when).toContain("assigned work");
    bb.storage.database().prepare("INSERT INTO report_type_routes(project_id,kind,route) VALUES (?,?,?)").run(projectId, "legacy", "lead");
    expect((await list()).find(t => t.kind === "legacy")?.when).toBeNull();
    await set("reportTypes.legacy", "manager");
    await set("reportDeliveryModes.legacy", "steer");
    await set("reportWhen.legacy", null);
    await expect(set("reportTypes.custom", "lead")).rejects.toThrow(/reportWhen\.custom/);
    await expect(set("reportWhen.custom", 1)).rejects.toThrow(/string/);
    await expect(set("reportWhen.custom", "x".repeat(501))).rejects.toThrow(/500/);
    await expect(set("reportWhen.custom", "sk-proj-" + "a".repeat(30))).rejects.toThrow(/secret|key/i);
    await set("reportWhen.custom", "  First\r\nSecond  ");
    expect((await list()).some(t => t.kind === "custom")).toBe(false);
    await set("reportAction.custom", "Review this.");
    await set("reportTypes.custom", "none");
    expect((await list()).find(t => t.kind === "custom")).toMatchObject({when: "First\nSecond", action: "Review this."});
    await expect(set("reportWhen.custom", null)).rejects.toThrow(/guidance/);
    await set("reportTypes.custom", null);
    await expect(set("reportTypes.custom", "lead")).rejects.toThrow(/guidance/);
    await set("reportAction.ready", null);
    expect((await list()).find(t => t.kind === "ready")?.action).toBeNull();
    await set("reportTypes.ready", null); await set("reportTypes.ready", "lead");
    expect((await list()).find(t => t.kind === "ready")?.action).toContain("Review");
  } finally { await harness.dispose(); }
});

it("keeps guidance outside project archive snapshots", async () => {
  const {bb, harness} = createFakePluginHost({pluginId: "work-board"});
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({name: "Example", prefix: "EXA", color: "blue"});
    const before = captureProject(bb, store, project.id);
    setReportGuidance(bb.storage.database(), project.id, "ready", "when", "A local instruction.");
    setReportGuidance(bb.storage.database(), project.id, "ready", "action", "A local action.");
    expect(captureProject(bb, store, project.id)).toEqual(before);
  } finally { await harness.dispose(); }
});

it("delivers action but keeps it out of saved state", async () => {
  const {bb, harness} = createFakePluginHost({pluginId: "work-board"});
  try {
    await plugin(bb);
    const run = (args: string[]) => harness.runCli(args, {threadId: "thr_sender"});
    await run(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await run(["create", "--project", "EXA", "--title", "Card"]);
    const db = bb.storage.database();
    const task = db.prepare<[], {id: string}>("SELECT id FROM tasks").get()!;
    db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role) VALUES ('01ARZ3NDEKTSV4RRFFQ69G5FAV',?,'thr_lead','p','lead','idle','2026-01-01','2026-01-01','lead')").run(task.id);
    harness.sdk.stub("threads.get", async ({threadId}: {threadId: string}) => makeThreadResponse({id: threadId, status: "active", parentThreadId: null}));
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    harness.sdk.stub("threads.send", async () => ({}) as never);
    expect((await run(["report", "EXA-1", "--kind", "ready", "--body", "Finished"])).exitCode).toBe(0);
    expect(JSON.stringify(harness.sdk.callsTo("threads.send"))).toContain("What to do: Review the result");
    expect(db.prepare<[string], {progress_note: string}>("SELECT progress_note FROM tasks WHERE id=?").get(task.id)!.progress_note).not.toContain("What to do");
    const projectId = db.prepare<[], {id: string}>("SELECT id FROM projects WHERE prefix='EXA'").get()!.id;
    await harness.callRpc("config.set", {projectId, key: "reportAction.ready", value: null});
    await run(["report", "EXA-1", "--kind", "ready", "--body", "No action"]);
    expect(JSON.stringify(harness.sdk.callsTo("threads.send").at(-1))).not.toContain("What to do:");
    db.prepare("INSERT INTO attention_manager(tracker_id,manager) VALUES (?,?)").run(projectId, "thr_lead");
    await run(["report", "EXA-1", "--incident", "--body", "Incident"]);
    expect(JSON.stringify(harness.sdk.callsTo("threads.send").at(-1))).not.toContain("What to do:");
    const show = await run(["show", "EXA-1", "--brief"]);
    expect(show.stdout, show.stderr).toContain("Report types:");
    expect((await run(["report-types", "--project", "EXA", "--json"])).stdout).toContain('"kind":"ready"');
  } finally { await harness.dispose(); }
});

it("exposes active maps and explains unknown and legacy report types", async () => {
  const {bb, harness} = createFakePluginHost({pluginId: "work-board"});
  try {
    await plugin(bb);
    const run = (args: string[]) => harness.runCli(args, {threadId: "thr_sender"});
    await run(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await run(["create", "--project", "EXA", "--title", "Card"]);
    const db = bb.storage.database();
    const projectId = db.prepare<[], {id: string}>("SELECT id FROM projects WHERE prefix='EXA'").get()!.id;
    await harness.callRpc("config.set", {projectId, key: "reportWhen.staged", value: "Pending"});
    db.prepare("INSERT INTO report_type_routes(project_id,kind,route) VALUES (?,?,?)").run(projectId, "legacy", "up");
    const all = await harness.callRpc("config.get", {projectId}) as {values: {reportWhen: Record<string, unknown>; reportAction: Record<string, unknown>}};
    expect(all.values.reportWhen).toMatchObject({legacy: null});
    expect(all.values.reportWhen).not.toHaveProperty("staged");
    expect(all.values.reportAction).not.toHaveProperty("staged");
    for (const key of ["reportWhen", "reportAction"]) await expect(harness.callRpc("config.set", {projectId, key, value: {}})).rejects.toThrow(/read-only/);
    for (const value of ["123", "true"]) expect((await run(["config", "set", "reportWhen.staged", value, "--project", "EXA"])).exitCode).toBe(1);
    harness.sdk.stub("threads.get", async ({threadId}: {threadId: string}) => makeThreadResponse({id: threadId, status: "active", parentThreadId: null}));
    const brief = await run(["show", "EXA-1", "--brief"]);
    expect(brief.stdout).toContain("legacy: missing guidance; recipient: up (lead sends to manager, others to lead)");
    expect((await run(["show", "EXA-1"])).stdout).not.toContain("Report types:");
    expect((await run(["show", "EXA-1", "--json"])).stdout).not.toContain("Report types:");
    expect((await run(["report", "EXA-1", "--kind", "unknown", "--body", "Update"])).stderr).toContain("Available report types: blocker, legacy, question, ready");
    for (const kind of ["blocker", "legacy", "question", "ready"]) await harness.callRpc("config.set", {projectId, key: `reportTypes.${kind}`, value: null});
    expect((await run(["report", "EXA-1", "--kind", "unknown", "--body", "Update"])).stderr).toContain("Available report types: none");
  } finally { await harness.dispose(); }
});
