import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import plugin from "../server";

it("stores independent routes, preserves manager bits, and records self suppression and typed state", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await plugin(bb);
    const run = (args: string[], threadId = "thr_lead") => harness.runCli(args, { threadId });
    expect((await run(["project", "create", "--name", "Example", "--prefix", "EXA"])).exitCode).toBe(0);
    expect((await run(["create", "--project", "EXA", "--title", "Card"])).exitCode).toBe(0);
    const db = bb.storage.database();
    const project = db.prepare<[], {id: string}>("SELECT id FROM projects WHERE prefix='EXA'").get()!;
    const task = db.prepare<[string], {id: string}>("SELECT id FROM tasks WHERE project_id=?").get(project.id)!;
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: threadId === "thr_lead" ? "thr_manager" : null }));
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    harness.sdk.stub("threads.send", async () => ({}) as never);
    db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role) VALUES ('link',?,'thr_lead','p','lead','idle','2026-01-01','2026-01-01','lead'),('manager-link',?,'thr_manager','p','manager','idle','2026-01-01','2026-01-01',NULL)").run(task.id, task.id);
    db.prepare("INSERT INTO attention_manager(tracker_id,manager) VALUES (?,?)").run(project.id, "thr_manager");
    const set = (key: string, value: string) => run(["config", "set", key, value, "--project", "EXA"]);
    expect((await set("reportTypes.InCiDeNt", "none")).exitCode).toBe(1);
    await expect(harness.callRpc("config.set", { projectId: project.id, key: "reportTypes.incident", value: "none" })).rejects.toThrow(/reserved/i);
    expect((await run(["report", "EXA-1", "--kind", "incident", "--body", "Update"])).exitCode).toBe(1);
    expect((await set("reportDeliveryModes.ready", "invalid")).exitCode).toBe(1);
    expect(JSON.parse((await run(["config", "get", "reportDeliveryModes.ready", "--project", "EXA", "--json"])).stdout).values["reportDeliveryModes.ready"]).toBe("queue");
    await set("reportWhen.info", "Send an update.");
    expect((await set("reportTypes.INFO", "both")).exitCode).toBe(0);
    expect((await set("notifyReadyReports", "off")).exitCode).toBe(0);
    expect((await set("reportTypes.ready", "manager")).exitCode).toBe(0);
    expect((await set("notifyReadyReports", "on")).exitCode).toBe(0);
    const get = await run(["config", "get", "reportTypes.ready", "--project", "EXA", "--json"]);
    expect(JSON.parse(get.stdout).values["reportTypes.ready"]).toBe("both");
    expect((await set("reportTypes.ready", "null")).exitCode).toBe(0);
    expect((await set("notifyReadyReports", "on")).exitCode).toBe(0);
    expect(JSON.parse((await run(["config", "get", "reportTypes.ready", "--project", "EXA", "--json"])).stdout).values["reportTypes.ready"]).toBeNull();
    expect((await set("reportTypes.info", "lead")).exitCode).toBe(0);
    expect((await run(["update", "EXA-1", "--progress", "Handoff: /notes/example.md"])).exitCode).toBe(0);
    const report = await run(["report", "EXA-1", "--kind", "INFO", "--need", "Notice", "--body", "Update", "--json"]);
    expect(report.exitCode, report.stderr).toBe(0);
    expect(JSON.parse(report.stdout).receipts).toMatchObject([{ role: "lead", outcome: "suppressed", reason: "self" }]);
    expect(db.prepare<[string], {progress_kind: string; progress_note: string}>("SELECT progress_kind,progress_note FROM tasks WHERE id=?").get(task.id)).toMatchObject({ progress_kind: "info", progress_note: "Handoff: /notes/example.md\n\n**INFO**\n\nNeeded: Notice\n\nUpdate" });
    const log = await run(["report-log", "EXA-1", "--json"]);
    expect(JSON.parse(log.stdout).entries).toMatchObject([{ kind: "info", reason: "self" }]);
    expect((await run(["update", "EXA-1", "--title", "Changed"])).exitCode).toBe(0);
    expect(db.prepare<[string], {progress_kind: string}>("SELECT progress_kind FROM tasks WHERE id=?").get(task.id)?.progress_kind).toBe("info");
    const list = await run(["list", "--project", "EXA", "--progress-kind", "INFO", "--json"]);
    expect(JSON.parse(list.stdout).tasks).toHaveLength(1);
    await run(["update", "EXA-1", "--clear-progress"]);
    expect(db.prepare<[string], {progress_kind: string | null}>("SELECT progress_kind FROM tasks WHERE id=?").get(task.id)?.progress_kind).toBeNull();
  } finally { await harness.dispose(); }
});

it("routes custom reports and incidents independently of the verdict steering setting", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await plugin(bb);
    const run = (args: string[], threadId = "thr_sender") => harness.runCli(args, { threadId });
    await run(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await run(["create", "--project", "EXA", "--title", "Card"]);
    const db = bb.storage.database();
    const project = db.prepare<[], {id: string}>("SELECT id FROM projects WHERE prefix='EXA'").get()!;
    const task = db.prepare<[string], {id: string}>("SELECT id FROM tasks WHERE project_id=?").get(project.id)!;
    db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role) VALUES ('link',?,'thr_lead','p','lead','idle','2026-01-01','2026-01-01','lead')").run(task.id);
    db.prepare("INSERT INTO attention_manager(tracker_id,manager) VALUES (?,?)").run(project.id, "thr_manager");
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: "thr_someone_else" }));
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    harness.sdk.stub("threads.send", async () => ({}) as never);
    const config = (key: string, value: string) => run(["config", "set", key, value, "--project", "EXA"]);
    expect((await run(["report", "EXA-1", "--kind", "info", "--body", "Update"])).exitCode).toBe(1);
    await config("reportWhen.info", "Send an update.");
    await config("reportTypes.info", "both");
    await config("steerReviewerVerdicts", "on");
    let report = await run(["report", "EXA-1", "--kind", "info", "--body", "Update", "--json"]);
    expect(report.exitCode, report.stderr).toBe(0);
    expect(JSON.parse(report.stdout).receipts).toMatchObject([{ role: "lead", outcome: "sent" }, { role: "manager", outcome: "sent" }]);
    let calls = harness.sdk.callsTo("threads.send") as Array<[{threadId: string; mode: string}]>;
    expect(calls.map(([call]) => [call.threadId, call.mode])).toEqual([["thr_lead", "queue-if-active"], ["thr_manager", "queue-if-active"]]);
    db.prepare("UPDATE attention_manager SET manager='thr_lead' WHERE tracker_id=?").run(project.id);
    report = await run(["report", "EXA-1", "--kind", "info", "--body", "Coalesced", "--json"]);
    expect(JSON.parse(report.stdout).receipts).toMatchObject([{ role: "lead", outcome: "sent" }, { role: "manager", outcome: "suppressed", reason: "duplicate" }]);
    db.prepare("UPDATE attention_manager SET manager='thr_manager' WHERE tracker_id=?").run(project.id);
    await config("reportDeliveryModes.info", "steer");
    report = await run(["report", "EXA-1", "--kind", "info", "--body", "Again", "--json"]);
    expect(report.exitCode, report.stderr).toBe(0);
    calls = harness.sdk.callsTo("threads.send") as Array<[{threadId: string; mode: string}]>;
    expect(calls.slice(-2).map(([call]) => call.mode)).toEqual(["steer-if-active", "steer-if-active"]);
    await config("reportTypes.info", "none");
    report = await run(["report", "EXA-1", "--incident", "--body", "Incident", "--json"]);
    expect(report.exitCode, report.stderr).toBe(0);
    calls = harness.sdk.callsTo("threads.send") as Array<[{threadId: string; mode: string}]>;
    expect(calls.at(-1)?.[0]).toMatchObject({ threadId: "thr_manager", mode: "queue-if-active" });
    db.prepare("UPDATE attention_manager SET manager='thr_sender' WHERE tracker_id=?").run(project.id);
    report = await run(["report", "EXA-1", "--incident", "--body", "Self incident", "--json"]);
    expect(JSON.parse(report.stdout).receipts).toMatchObject([{ role: "manager", outcome: "suppressed", reason: "self" }]);
    expect(db.prepare<[string], {progress_kind: string | null}>("SELECT progress_kind FROM tasks WHERE id=?").get(task.id)?.progress_kind).toBeNull();
  } finally { await harness.dispose(); }
});

it("retains successful delivery and state when the other role is unavailable", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await plugin(bb);
    const run = (args: string[]) => harness.runCli(args, { threadId: "thr_sender" });
    await run(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await run(["create", "--project", "EXA", "--title", "Card"]);
    const db = bb.storage.database();
    const { id: task } = db.prepare<[], {id: string}>("SELECT id FROM tasks LIMIT 1").get()!;
    db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role) VALUES ('link',?,'thr_lead','p','lead','idle','2026-01-01','2026-01-01','lead')").run(task);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: null }));
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    harness.sdk.stub("threads.send", async () => ({}) as never);
    await run(["config", "set", "reportTypes.ready", "both", "--project", "EXA"]);
    const result = await run(["report", "EXA-1", "--kind", "ready", "--body", "Done", "--json"]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).receipts).toMatchObject([{ role: "lead", outcome: "sent" }, { role: "manager", outcome: "failed", reason: "missing_recipient" }]);
    expect(db.prepare<[string], {progress_kind: string}>("SELECT progress_kind FROM tasks WHERE id=?").get(task)?.progress_kind).toBe("ready");
    const journal = JSON.parse((await run(["report-log", "EXA-1", "--json"])).stdout).entries;
    expect(journal).toMatchObject([{ targetRole: "manager", reason: "missing_recipient" }, { targetRole: "lead", reason: "delivered" }]);
  } finally { await harness.dispose(); }
});

it("validates report kinds and action needs before saving state or delivery", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await plugin(bb);
    const run = (args: string[]) => harness.runCli(args, { threadId: "thr_sender" });
    await run(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await run(["create", "--project", "EXA", "--title", "Card"]);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: null }));
    for (const [kind, need] of [["info", null], ["question", null], ["blocker", "none"]] as const) {
      const args = ["report", "EXA-1", "--kind", kind, "--body", "Update"];
      if (need !== null) args.push("--need", need);
      expect((await run(args)).exitCode).toBe(1);
    }
    const missingNeed = await run(["report", "EXA-1", "--kind", "question", "--body", "Update", "--json"]);
    expect(JSON.parse(missingNeed.stdout).error.code).toBe("missing_need");
    expect(JSON.parse(missingNeed.stdout).error.hint).toContain("update KEY --progress");
    const card = JSON.parse((await run(["show", "EXA-1", "--json"])).stdout).task;
    expect(card.progressNote).toBeNull();
    expect(bb.storage.database().prepare<[], {n: number}>("SELECT COUNT(*) AS n FROM report_delivery_log").get()?.n).toBe(0);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  } finally { await harness.dispose(); }
});

it("filters typed state before pagination, including a removed type", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await plugin(bb);
    const run = (args: string[]) => harness.runCli(args, { threadId: "thr_sender" });
    await run(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await run(["config", "set", "reportWhen.info", "Send an update.", "--project", "EXA"]);
    await run(["config", "set", "reportTypes.info", "none", "--project", "EXA"]);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: null }));
    for (let i = 0; i < 4; i++) {
      await run(["create", "--project", "EXA", "--title", `Card ${i}`]);
      if (i % 2 === 0) expect((await run(["report", `EXA-${i + 1}`, "--kind", "info", "--body", "Update"])).exitCode).toBe(0);
    }
    await run(["config", "set", "reportTypes.info", "null", "--project", "EXA"]);
    const page = JSON.parse((await run(["list", "--project", "EXA", "--progress-kind", "INFO", "--limit", "1", "--json"])).stdout);
    expect(page.tasks).toHaveLength(1);
    expect(page.nextCursor).toBeTruthy();
    const second = JSON.parse((await run(["list", "--project", "EXA", "--progress-kind", "info", "--limit", "1", "--cursor", page.nextCursor, "--json"])).stdout);
    expect(second.tasks).toHaveLength(1);
    expect(second.tasks[0].id).not.toBe(page.tasks[0].id);
    expect(second.nextCursor).toBeNull();
  } finally { await harness.dispose(); }
});

it("routes a helper to the card lead even when its parent is another holder", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await plugin(bb);
    const run = (args: string[]) => harness.runCli(args, { threadId: "thr_helper" });
    await run(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await run(["create", "--project", "EXA", "--title", "Card"]);
    const db = bb.storage.database();
    const { id: task } = db.prepare<[], {id: string}>("SELECT id FROM tasks LIMIT 1").get()!;
    const insert = db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role) VALUES (?,?,?,'p','session','idle','2026-01-01','2026-01-01',?)");
    insert.run("lead-link", task, "thr_lead", "lead");
    insert.run("other-link", task, "thr_other", null);
    harness.sdk.stub("threads.get", async ({ threadId }: {threadId: string}) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: threadId === "thr_helper" ? "thr_other" : null }));
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    harness.sdk.stub("threads.send", async () => ({}) as never);
    const result = await run(["report", "EXA-1", "--kind", "ready", "--body", "Update", "--json"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ stateUpdated: false, receipts: [{ role: "lead", threadId: "thr_lead", outcome: "sent" }] });
    expect(db.prepare<[string], {progress_note: string | null}>("SELECT progress_note FROM tasks WHERE id=?").get(task)?.progress_note).toBeNull();
  } finally { await harness.dispose(); }
});

it("covers incidents, manager-only routes, policy suppression, attachments and journal pagination", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await plugin(bb);
    const run = (args: string[], threadId = "thr_sender") => harness.runCli(args, { threadId });
    await run(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await run(["create", "--project", "EXA", "--title", "Card"]);
    const db = bb.storage.database();
    const project = db.prepare<[], {id: string}>("SELECT id FROM projects WHERE prefix='EXA'").get()!;
    harness.sdk.stub("threads.get", async ({ threadId }: {threadId: string}) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: threadId === "thr_manager" ? null : "thr_parent" }));
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    harness.sdk.stub("threads.send", async () => ({}) as never);
    const set = (key: string, value: string) => run(["config", "set", key, value, "--project", "EXA"]);
    for (const kind of ["ready", "question", "blocker"]) await set(`reportTypes.${kind}`, "none");
    let result = await run(["report", "EXA-1", "--kind", "ready", "--body", "Policy", "--json"]);
    expect(JSON.parse(result.stdout).receipts).toMatchObject([{ reason: "policy_none", outcome: "suppressed" }]);
    const missing = await run(["report", "EXA-1", "--incident", "--body", "Missing", "--json"], "thr_missing");
    expect(missing.exitCode).toBe(1);
    expect(JSON.parse(missing.stdout).receipts).toMatchObject([{ role: "manager", reason: "missing_recipient" }]);
    db.prepare("INSERT INTO attention_manager(tracker_id,manager) VALUES (?,?)").run(project.id, "thr_manager");
    const question = await run(["question", "add", "EXA-1", "--prompt", "Decide?", "--option", "Yes", "--option", "No", "--json"], "thr_incident");
    expect(question.exitCode, question.stderr).toBe(0);
    const guarded = await run(["report", "EXA-1", "--kind", "question", "--need", "Decide", "--body", "Wait", "--json"], "thr_incident");
    expect(guarded.exitCode).toBe(1);
    expect(JSON.parse(guarded.stdout).error.code).toBe("owner_question_open");
    expect(JSON.parse(guarded.stdout).error.hint).toContain("update KEY --progress");
    result = await run(["report", "EXA-1", "--incident", "--body", "Incident", "--json"], "thr_incident");
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ attached: true, receipts: [{ role: "manager", outcome: "sent" }] });
    await set("reportWhen.info", "Send an update.");
    await set("reportTypes.info", "manager");
    result = await run(["report", "EXA-1", "--kind", "info", "--body", "Custom", "--json"], "thr_new");
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ attached: true, receipts: [{ role: "manager", outcome: "sent" }] });
    const page = JSON.parse((await run(["report-log", "EXA-1", "--limit", "1", "--json"])).stdout);
    const next = JSON.parse((await run(["report-log", "EXA-1", "--limit", "1", "--cursor", String(page.nextCursor), "--json"])).stdout);
    expect(page.entries).toHaveLength(1);
    expect(next.entries[0].id).toBeLessThan(page.entries[0].id);
    const all = JSON.parse((await run(["report-log", "EXA-1", "--json"])).stdout).entries;
    expect(all.some((entry: {reason: string}) => entry.reason === "policy_none")).toBe(true);
    harness.sdk.stub("threads.get", async ({ threadId }: {threadId: string}) => ({ ...makeThreadResponse({ id: threadId, status: "active", parentThreadId: null }), archivedAt: threadId === "thr_manager" ? 1 : null }) as never);
    result = await run(["report", "EXA-1", "--kind", "info", "--body", "Archived", "--json"]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).receipts).toMatchObject([{ reason: "recipient_unavailable" }]);
  } finally { await harness.dispose(); }
});

it("appends queued reports but steers without appending and keeps the first delivery pointer", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await plugin(bb);
    const run = (args: string[]) => harness.runCli(args, { threadId: "thr_sender" });
    await run(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await run(["create", "--project", "EXA", "--title", "Card"]);
    const db = bb.storage.database();
    const project = db.prepare<[], {id: string}>("SELECT id FROM projects WHERE prefix='EXA'").get()!;
    const task = db.prepare<[string], {id: string}>("SELECT id FROM tasks WHERE project_id=?").get(project.id)!;
    db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role) VALUES ('link',?,'thr_lead','p','lead','idle','2026-01-01','2026-01-01','lead')").run(task.id);
    db.prepare("INSERT INTO attention_manager(tracker_id,manager) VALUES (?,?)").run(project.id, "thr_manager");
    harness.sdk.stub("threads.get", async ({ threadId }: {threadId: string}) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: null }));
    harness.sdk.stub("threads.queuedMessages.list", async () => [{ id: "queued_example", originPluginId: "work-board", state: "waiting", editable: true, updatedAt: 1, content: [{ type: "text", text: "Previous", mentions: [] }] }] as never);
    harness.sdk.stub("threads.queuedMessages.update", async () => ({}) as never);
    harness.sdk.stub("threads.send", async () => ({}) as never);
    await run(["config", "set", "reportTypes.ready", "both", "--project", "EXA"]);
    let result = await run(["report", "EXA-1", "--kind", "ready", "--body", "x".repeat(5000), "--json"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(2);
    expect(db.prepare<[string], {progress_note: string}>("SELECT progress_note FROM tasks WHERE id=?").get(task.id)?.progress_note).toContain("full report went to @thread:thr_lead");
    await run(["config", "set", "reportDeliveryModes.ready", "steer", "--project", "EXA"]);
    result = await run(["report", "EXA-1", "--kind", "ready", "--body", "Steer", "--json"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(2);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(2);
  } finally { await harness.dispose(); }
});

it("exposes independent modes and retires the former global key", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    const { id: projectId } = bb.storage.database().prepare<[], {id: string}>("SELECT id FROM projects WHERE prefix='EXA'").get()!;
    const set = (key: string, value: unknown) => harness.callRpc("config.set", { projectId, key, value });
    const get = (key?: string) => harness.callRpc("config.get", { projectId, ...(key ? { key } : {}) }) as Promise<{values: Record<string, unknown>}>;
    await set("reportDeliveryModes.ready", "steer");
    expect((await get("reportDeliveryModes.ready")).values).toEqual({ "reportDeliveryModes.ready": "steer" });
    expect((await get("reportDeliveryModes.question")).values).toEqual({ "reportDeliveryModes.question": "queue" });
    expect((await get("reportDeliveryModes.absent")).values).toEqual({ "reportDeliveryModes.absent": null });
    expect((await get("reportDeliveryMode")).values).toEqual({ reportDeliveryMode: null });
    expect((await get()).values).toMatchObject({ reportDeliveryModes: { ready: "steer", question: "queue", blocker: "queue" } });
    expect((await get()).values).not.toHaveProperty("reportDeliveryMode");
    await expect(set("reportDeliveryMode", "queue")).rejects.toThrow("reportDeliveryModes.<kind>");
    await expect(set("reportDeliveryModes.absent", "steer")).rejects.toThrow();
    await expect(set("reportDeliveryModes.ready", "invalid")).rejects.toThrow();
    await set("reportTypes.ready", null);
    expect((await get("reportDeliveryModes.ready")).values).toEqual({ "reportDeliveryModes.ready": null });
    await set("reportTypes.ready", "lead");
    expect((await get("reportDeliveryModes.ready")).values).toEqual({ "reportDeliveryModes.ready": "queue" });
  } finally { await harness.dispose(); }
});

it("delivers and journals each report type's own mode", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await plugin(bb);
    const run = (args: string[]) => harness.runCli(args, { threadId: "thr_sender" });
    await run(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await run(["create", "--project", "EXA", "--title", "Card"]);
    const db = bb.storage.database();
    const { id: task } = db.prepare<[], {id: string}>("SELECT id FROM tasks LIMIT 1").get()!;
    db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role) VALUES ('link',?,'thr_lead','p','lead','idle','2026-01-01','2026-01-01','lead')").run(task);
    harness.sdk.stub("threads.get", async ({ threadId }: {threadId: string}) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: null }));
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    harness.sdk.stub("threads.send", async () => ({}) as never);
    expect((await run(["config", "set", "reportDeliveryModes.question", "steer", "--project", "EXA"])).exitCode).toBe(0);
    expect((await run(["report", "EXA-1", "--kind", "ready", "--body", "Done"])).exitCode).toBe(0);
    expect((await run(["report", "EXA-1", "--kind", "question", "--need", "Please choose an option", "--body", "Question"])).exitCode).toBe(0);
    const calls = harness.sdk.callsTo("threads.send") as Array<[{mode: string}]>;
    expect(calls.map(([call]) => call.mode)).toEqual(["queue-if-active", "steer-if-active"]);
    const entries = JSON.parse((await run(["report-log", "EXA-1", "--json"])).stdout).entries;
    expect(entries).toMatchObject([{ kind: "question", mode: "steer", outcome: "sent" }, { kind: "ready", mode: "queue", outcome: "sent" }]);
  } finally { await harness.dispose(); }
});
