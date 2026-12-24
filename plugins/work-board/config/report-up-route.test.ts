import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import plugin from "../server";
import { createStore } from "../api";
import { BASELINE_VERSION } from "../db/baseline";
import { initializeTasksSchema, MIGRATIONS } from "../db/schema";
import { getWorkflowPolicy } from "../shared/workflow-policy";
import { reportRoute, setReportRoute, setReportGuidance } from "./report-notifications";

function deferred() { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; }

async function setup(options: { manager?: string | null; queued?: () => Promise<unknown[]> } = {}) {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  await plugin(bb);
  const run = (args: string[], threadId = "thr_lead") => harness.runCli(args, { threadId });
  await run(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await run(["create", "--project", "EXA", "--title", "Card"]);
  const db = bb.storage.database();
  const project = db.prepare<[], {id: string}>("SELECT id FROM projects WHERE prefix='EXA'").get()!;
  const task = db.prepare<[string], {id: string}>("SELECT id FROM tasks WHERE project_id=?").get(project.id)!;
  db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role) VALUES ('lead-link',?,'thr_lead','p','lead','idle','2026-01-01','2026-01-01','lead')").run(task.id);
  const manager = options.manager === undefined ? "thr_manager" : options.manager;
  if (manager) db.prepare("INSERT INTO attention_manager(tracker_id,manager) VALUES (?,?)").run(project.id, manager);
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: null }));
  harness.sdk.stub("threads.queuedMessages.list", options.queued ?? (async () => []));
  harness.sdk.stub("threads.send", async () => ({}) as never);
  const config = (key: string, value: string) => run(["config", "set", key, value, "--project", "EXA"]);
  const sent = () => (harness.sdk.callsTo("threads.send") as Array<[{threadId: string; mode: string}]>).map(([call]) => [call.threadId, call.mode]);
  return { bb, harness, run, db, project, task, config, sent };
}

it("accepts up through keyed CLI/RPC, rejects unknown routes, and shows it in the type list", async () => {
  const { harness, run, project, config } = await setup();
  try {
    expect((await config("reportTypes.ready", "up")).exitCode).toBe(0);
    expect(JSON.parse((await run(["config", "get", "reportTypes.ready", "--project", "EXA", "--json"])).stdout).values["reportTypes.ready"]).toBe("up");
    expect((await harness.callRpc("config.set", { projectId: project.id, key: "reportTypes.question", value: "up" }) as {value: string}).value).toBe("up");
    expect((await config("reportTypes.ready", "sideways")).exitCode).toBe(1);
    expect(JSON.parse((await run(["config", "get", "reportTypes.ready", "--project", "EXA", "--json"])).stdout).values["reportTypes.ready"]).toBe("up");
  } finally { await harness.dispose(); }
});

it("explains the up route in config set help", async () => {
  const { harness, run } = await setup();
  try {
    const help = (await run(["config", "set", "--help"])).stdout;
    expect(help).toContain("reportTypes.<kind>");
    expect(help).toContain("reportWhen.<kind>");
    expect(help).toContain("lead, manager, both, none, or `up`");
    expect(help).toContain("config set reportTypes.ready up --project EXA");
  } finally { await harness.dispose(); }
});

it("sends a report from the active lead to the manager once and saves typed state", async () => {
  const { harness, run, db, task, config, sent } = await setup();
  try {
    await config("reportTypes.ready", "up");
    const result = await run(["report", "EXA-1", "--kind", "ready", "--body", "Done", "--json"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ stateUpdated: true, receipts: [{ role: "manager", threadId: "thr_manager", outcome: "sent", reason: "delivered" }] });
    expect(sent()).toEqual([["thr_manager", "queue-if-active"]]);
    expect(db.prepare<[string], {progress_kind: string}>("SELECT progress_kind FROM tasks WHERE id=?").get(task.id)?.progress_kind).toBe("ready");
    expect(JSON.parse((await run(["report-log", "EXA-1", "--json"])).stdout).entries).toMatchObject([{ route: "up", targetRole: "manager", targetThread: "thr_manager", reason: "delivered" }]);
  } finally { await harness.dispose(); }
});

it("sends a report from any other sender only to the lead, even when the sender is the manager", async () => {
  const { harness, run, config, sent } = await setup();
  try {
    await config("reportTypes.ready", "up");
    let result = await run(["report", "EXA-1", "--kind", "ready", "--body", "Helper", "--json"], "thr_helper");
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ receipts: [{ role: "lead", threadId: "thr_lead", outcome: "sent" }] });
    result = await run(["report", "EXA-1", "--kind", "ready", "--body", "From manager", "--json"], "thr_manager");
    expect(JSON.parse(result.stdout)).toMatchObject({ receipts: [{ role: "lead", threadId: "thr_lead", outcome: "sent" }] });
    expect(sent()).toEqual([["thr_lead", "queue-if-active"], ["thr_lead", "queue-if-active"]]);
  } finally { await harness.dispose(); }
});

it("puts an up report on the card based on its configured route", async () => {
  const { harness, run, task, config } = await setup();
  try {
    await config("reportTypes.ready", "up");
    const shown = async () => (await harness.callRpc("listTaskCardMeta", { taskIds: [task.id] }) as { metadata: Array<{ report?: {kind: string} }> }).metadata[0]!.report;
    expect((await run(["report", "EXA-1", "--kind", "ready", "--body", "Done"])).exitCode).toBe(0);
    expect(await shown()).toMatchObject({kind: "ready"});
    // An independent session's report is saved on the card too, but only the lead receives it.
    expect((await run(["report", "EXA-1", "--kind", "ready", "--body", "Helper"], "thr_helper")).exitCode).toBe(0);
    expect(await shown()).toMatchObject({kind: "ready"});
  } finally { await harness.dispose(); }
});

it("suppresses a lead that is also the manager as self and keeps the lead route unchanged", async () => {
  const { harness, run, config, sent } = await setup({ manager: "thr_lead" });
  try {
    await config("reportTypes.ready", "up");
    const up = await run(["report", "EXA-1", "--kind", "ready", "--body", "Done", "--json"]);
    expect(up.exitCode, up.stderr).toBe(0);
    expect(JSON.parse(up.stdout).receipts).toMatchObject([{ role: "manager", outcome: "suppressed", reason: "self" }]);
    await config("reportTypes.ready", "lead");
    const lead = await run(["report", "EXA-1", "--kind", "ready", "--body", "Done", "--json"]);
    expect(JSON.parse(lead.stdout).receipts).toMatchObject([{ role: "lead", outcome: "suppressed", reason: "self" }]);
    expect(sent()).toEqual([]);
  } finally { await harness.dispose(); }
});

it("fails without a fallback when the selected recipient is missing", async () => {
  const noManager = await setup({ manager: null });
  try {
    await noManager.config("reportTypes.ready", "up");
    const result = await noManager.run(["report", "EXA-1", "--kind", "ready", "--body", "Done", "--json"]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).receipts).toMatchObject([{ role: "manager", threadId: null, outcome: "failed", reason: "missing_recipient" }]);
    expect(noManager.sent()).toEqual([]);
    expect(noManager.db.prepare<[string], {progress_kind: string}>("SELECT progress_kind FROM tasks WHERE id=?").get(noManager.task.id)?.progress_kind).toBe("ready");
  } finally { await noManager.harness.dispose(); }
  const noLead = await setup();
  try {
    noLead.db.prepare("UPDATE task_threads SET role=NULL WHERE id='lead-link'").run();
    await noLead.config("reportTypes.ready", "up");
    const result = await noLead.run(["report", "EXA-1", "--kind", "ready", "--body", "Done", "--json"], "thr_helper");
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).receipts).toMatchObject([{ role: "lead", outcome: "failed", reason: "missing_recipient" }]);
    expect(noLead.sent()).toEqual([]);
  } finally { await noLead.harness.dispose(); }
});

it.each(["sender", "recipient"])("suppresses a stale route when the %s authority changes during delivery", async change => {
  const entered = deferred(), release = deferred();
  const { harness, run, db, config, sent } = await setup({ queued: async () => { entered.release(); await release.promise; return []; } });
  try {
    await config("reportTypes.ready", "up");
    const pending = run(["report", "EXA-1", "--kind", "ready", "--body", "Done", "--json"]);
    await entered.promise;
    if (change === "sender") db.prepare("UPDATE task_threads SET role=NULL WHERE id='lead-link'").run();
    else db.prepare("UPDATE attention_manager SET manager='thr_other' WHERE 1=1").run();
    release.release();
    const result = await pending;
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).receipts).toMatchObject([{ role: "manager", outcome: "suppressed", reason: "routing_changed" }]);
    expect(sent()).toEqual([]);
  } finally { release.release(); await harness.dispose(); }
});

it("keeps up when a retired switch stays on and silences it when the switch goes off", async () => {
  const { harness, run, config } = await setup();
  try {
    const route = async () => JSON.parse((await run(["config", "get", "reportTypes.ready", "--project", "EXA", "--json"])).stdout).values["reportTypes.ready"];
    await config("reportTypes.ready", "up");
    expect(JSON.parse((await run(["config", "get", "notifyReadyReports", "--project", "EXA", "--json"])).stdout).values.notifyReadyReports).toBe("on");
    await config("notifyReadyReports", "on");
    expect(await route()).toBe("up");
    await config("notifyReadyReports", "off");
    expect(await route()).toBe("none");
  } finally { await harness.dispose(); }
});

it("preserves stored report routes across startup", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const db = bb.storage.database();
    setReportRoute(db, project.id, "ready", "both");
    setReportRoute(db, project.id, "question", null);
    setReportGuidance(db, project.id, "info", "when", "Send an update.");
    setReportRoute(db, project.id, "info", "manager");
    initializeTasksSchema(db);
    expect(reportRoute(db, project.id, "ready")).toBe("both");
    expect(reportRoute(db, project.id, "question")).toBeNull();
    expect(reportRoute(db, project.id, "info")).toBe("manager");
    setReportRoute(db, project.id, "ready", "up");
    initializeTasksSchema(db);
    expect(reportRoute(db, project.id, "ready")).toBe("up");
  } finally { await harness.dispose(); }
});

it("settles only the report captured by a delivered decision and preserves its text", async () => {
  const { bb, harness, run, task, config } = await setup();
  try {
    await config("reportTypes.ready", "manager");
    const state = () => bb.storage.database().prepare<[string], {pending_report_id: string | null; progress_kind: string; progress_note: string}>("SELECT pending_report_id,progress_kind,progress_note FROM tasks WHERE id=?").get(task.id)!;
    const show = async () => (await harness.callRpc("listTaskCardMeta", { taskIds: [task.id] }) as {metadata: Array<{report?: unknown}>}).metadata[0]!.report;
    expect((await run(["report", "EXA-1", "--kind", "ready", "--body", "First"])).exitCode).toBe(0);
    expect(state().pending_report_id).toBeTruthy();
    expect(await show()).toMatchObject({kind: "ready"});
    const decision = await harness.callRpc("createOwnerDecisionComment", {taskId: task.id, body: "Installed"}) as {delivery: {outcome: string}};
    expect(decision.delivery.outcome).toBe("sent");
    expect(state()).toMatchObject({pending_report_id: null, progress_kind: "ready"});
    expect(state().progress_note).toContain("First");
    expect(await show()).toBeUndefined();
    expect((await run(["report", "EXA-1", "--kind", "ready", "--body", "Second"])).exitCode).toBe(0);
    const old = state().pending_report_id;
    harness.sdk.stub("threads.send", async () => { throw new Error("offline"); });
    const failed = await harness.callRpc("createOwnerDecisionComment", {taskId: task.id, body: "Retry"}) as {delivery: {outcome: string}};
    expect(failed.delivery.outcome).toBe("failed");
    expect(state().pending_report_id).toBe(old);
  } finally { await harness.dispose(); }
});

it("keeps a replacement report while an earlier decision is in flight", async () => {
  const { bb, harness, run, task, config } = await setup();
  const entered = deferred(), release = deferred();
  try {
    await config("reportTypes.ready", "manager");
    await run(["report", "EXA-1", "--kind", "ready", "--body", "First"]);
    harness.sdk.stub("threads.send", async ({threadId}: {threadId: string}) => { if (threadId === "thr_lead") { entered.release(); await release.promise; } return {} as never; });
    const decision = harness.callRpc("createOwnerDecisionComment", {taskId: task.id, body: "Reply"});
    await entered.promise;
    await run(["report", "EXA-1", "--kind", "ready", "--body", "Replacement"]);
    const read = () => bb.storage.database().prepare<[string], {pending_report_id: string | null; progress_note: string}>("SELECT pending_report_id,progress_note FROM tasks WHERE id=?").get(task.id)!;
    const replacement = read().pending_report_id;
    release.release();
    await decision;
    expect(replacement).toBeTruthy();
    expect(read()).toMatchObject({pending_report_id: replacement});
    expect(read().progress_note).toContain("Replacement");
  } finally { release.release(); await harness.dispose(); }
});

it("stores independent project appearance and removes it with the type", async () => {
  const { bb, harness, run, task, project, config } = await setup();
  try {
    await config("reportTypes.ready", "manager");
    await run(["report", "EXA-1", "--kind", "ready", "--body", "Ready"]);
    const shown = async () => (await harness.callRpc("listTaskCardMeta", { taskIds: [task.id] }) as {metadata: Array<{report?: unknown}>}).metadata[0]!.report;
    expect(await shown()).toMatchObject({kind: "ready", icon: "done", color: "mediumseagreen"});
    expect((await config("reportIcon.ready", "rocket")).exitCode).toBe(0);
    expect((await config("reportColor.ready", "indianred")).exitCode).toBe(0);
    expect(await shown()).toMatchObject({kind: "ready", icon: "rocket", color: "indianred"});
    expect(reportRoute(bb.storage.database(), project.id, "ready")).toBe("manager");
    await config("reportIcon.ready", "hidden");
    expect(await shown()).toBeUndefined();
    await config("reportIcon.ready", "null");
    expect(await shown()).toMatchObject({icon: "done", color: "indianred"});
    await config("reportTypes.ready", "null");
    expect(await shown()).toBeUndefined();
    expect(bb.storage.database().prepare<[string], {progress_kind: string; progress_note: string}>("SELECT progress_kind,progress_note FROM tasks WHERE id=?").get(task.id)).toMatchObject({progress_kind: "ready", progress_note: expect.stringContaining("Ready")});
    expect(bb.storage.database().prepare("SELECT * FROM report_type_appearance WHERE project_id=? AND kind='ready'").get(project.id)).toBeUndefined();
  } finally { await harness.dispose(); }
});

it("clears the pending report when the card closes and does not restore it on reopening", async () => {
  const { bb, harness, run, task, config } = await setup();
  try {
    await config("reportTypes.ready", "manager");
    await run(["report", "EXA-1", "--kind", "ready", "--body", "Ready"]);
    const store = createStore(bb);
    const state = () => bb.storage.database().prepare<[string], {pending_report_id: string | null; progress_kind: string}>("SELECT pending_report_id,progress_kind FROM tasks WHERE id=?").get(task.id)!;
    expect(state().pending_report_id).toBeTruthy();
    store.tasks.updateTask(task.id, {status: "done"});
    expect(state()).toEqual({pending_report_id: null, progress_kind: "ready"});
    store.tasks.updateTask(task.id, {status: "todo"});
    expect(state()).toEqual({pending_report_id: null, progress_kind: "ready"});
  } finally { await harness.dispose(); }
});

it("backfills only open reports without a later delivered decision on upgrade", async () => {
  const { bb, harness, project } = await setup();
  try {
    const db = bb.storage.database(), store = createStore(bb);
    const pending = store.tasks.createTask({projectId: project.id, title: "Pending", status: "todo"});
    const sent = store.tasks.createTask({projectId: project.id, title: "Answered", status: "todo"});
    const failed = store.tasks.createTask({projectId: project.id, title: "Failed", status: "todo"});
    const closed = store.tasks.createTask({projectId: project.id, title: "Closed", status: "done"});
    for (const task of [pending, sent, failed, closed]) db.prepare("UPDATE tasks SET progress_kind='ready',progress_note='Saved',progress_updated_at='2026-01-01T00:00:00.000Z' WHERE id=?").run(task.id);
    for (const [task, outcome] of [[sent, "sent"], [failed, "failed"]] as const) {
      const comment = store.tasks.createComment({taskId: task.id, kind: "user", authorName: "You", body: "Answer"});
      db.prepare("UPDATE comments SET decision=1,created_at='2026-01-02T00:00:00.000Z' WHERE id=?").run(comment.id);
      db.prepare("INSERT INTO decision_deliveries(comment_id,attempt,payload) VALUES (?,?,?)").run(comment.id, "attempt", JSON.stringify({outcome}));
    }
    const reportMigration = BASELINE_VERSION + 1 + MIGRATIONS.findIndex(migration => String(migration).includes("report_type_appearance"));
    db.prepare("DELETE FROM schema_version WHERE version=?").run(reportMigration);
    db.exec("DROP TABLE report_type_appearance; ALTER TABLE tasks DROP COLUMN pending_report_id");
    initializeTasksSchema(db);
    const state = (id: string) => db.prepare<[string], {pending_report_id: string | null; progress_note: string}>("SELECT pending_report_id,progress_note FROM tasks WHERE id=?").get(id)!;
    expect(state(pending.id).pending_report_id).toBeTruthy();
    expect(state(failed.id).pending_report_id).toBeTruthy();
    expect(state(sent.id)).toEqual({pending_report_id: null, progress_note: "Saved"});
    expect(state(closed.id)).toEqual({pending_report_id: null, progress_note: "Saved"});
  } finally { await harness.dispose(); }
});

it("settles a report when a project move or workflow edit closes its retained status", async () => {
  const { bb, harness, run, task, project: source } = await setup();
  try {
    const store = createStore(bb), db = bb.storage.database();
    const target = store.tasks.createProject({name: "Destination", prefix: "DST", color: "blue"});
    const policy = { ...getWorkflowPolicy(target), closedStatuses: ["backlog", "done", "canceled"] };
    store.tasks.updateProject(target.id, {workflowPolicy: policy});
    const pending = () => db.prepare<[string], {pending_report_id: string | null}>("SELECT pending_report_id FROM tasks WHERE id=?").get(task.id)!.pending_report_id;
    await run(["report", "EXA-1", "--kind", "ready", "--body", "Pending"]);
    expect(pending()).toBeTruthy();
    store.tasks.moveTaskToProject(task.id, target.id);
    expect(pending()).toBeNull();
    store.tasks.moveTaskToProject(task.id, source.id);
    await run(["report", task.id, "--kind", "ready", "--body", "Again"]);
    expect(pending()).toBeTruthy();
    const project = store.tasks.getTask(task.id)!.projectId;
    store.tasks.updateProject(project, {workflowPolicy: {...getWorkflowPolicy(store.tasks.getProject(project)!), closedStatuses: ["backlog", "done", "canceled"]}});
    expect(pending()).toBeNull();
  } finally { await harness.dispose(); }
});

it("does not resurrect a report when its truncated text gains a delivery pointer after a reply", async () => {
  const { bb, harness, run, task, config } = await setup();
  const entered = deferred(), release = deferred();
  try {
    await config("reportTypes.ready", "manager");
    harness.sdk.stub("threads.send", async ({threadId}: {threadId: string}) => { if (threadId === "thr_manager") { entered.release(); await release.promise; } return {} as never; });
    const report = run(["report", "EXA-1", "--kind", "ready", "--body", "A".repeat(5000)]);
    await entered.promise;
    await harness.callRpc("createOwnerDecisionComment", {taskId: task.id, body: "Reply"});
    release.release();
    expect((await report).exitCode).toBe(0);
    const row = bb.storage.database().prepare<[string], {pending_report_id: string | null; progress_kind: string; progress_note: string}>("SELECT pending_report_id,progress_kind,progress_note FROM tasks WHERE id=?").get(task.id)!;
    expect(row).toMatchObject({pending_report_id: null, progress_kind: "ready", progress_note: expect.stringContaining("the full report went to")});
  } finally { release.release(); await harness.dispose(); }
});

it("a hidden newer report replaces the visible one while preserving its own text", async () => {
  const { bb, harness, run, task, config } = await setup();
  try {
    await config("reportTypes.ready", "manager");
    await run(["report", "EXA-1", "--kind", "ready", "--body", "Visible"]);
    const read = () => bb.storage.database().prepare<[string], {pending_report_id: string | null; progress_kind: string; progress_note: string}>("SELECT pending_report_id,progress_kind,progress_note FROM tasks WHERE id=?").get(task.id)!;
    const first = read().pending_report_id;
    expect((await run(["report", "EXA-1", "--kind", "question", "--need", "Choose an option", "--body", "Hidden"])).exitCode).toBe(0);
    expect(read()).toMatchObject({progress_kind: "question", progress_note: expect.stringContaining("Hidden")});
    expect(read().pending_report_id).toBeTruthy();
    expect(read().pending_report_id).not.toBe(first);
    expect((await harness.callRpc("listTaskCardMeta", {taskIds: [task.id]}) as {metadata: Array<{report?: unknown}>}).metadata[0]!.report).toBeUndefined();
  } finally { await harness.dispose(); }
});
