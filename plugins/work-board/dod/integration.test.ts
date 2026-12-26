import { describe, expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { createUlid } from "../db/store";
import { cardOrdinaryBytes } from "../archive/card-size";
import { consumeGrant, issueGrant, GRANT_TTL_MS, MAX_OUTSTANDING_GRANTS } from "../session-roles/grants";
import { getWorkflowPolicy } from "../shared/workflow-policy";
import { validateDodJournal } from "../archive/dod-replay";
import { changeDod, readDod, setDodChecked } from "./store";
import { oldChange, oldMark } from "./old-notes.fixtures";

async function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, title: "Session" }));
  await plugin(bb);
  const db = bb.storage.database();
  const cli = (...args: string[]) => harness.runCli(args);
  const call = (method: string, input: unknown, caller?: unknown) => harness.callRpc(method, input, caller ? { experimental_caller: caller } as never : undefined) as Promise<any>;
  const project = await cli("project", "create", "--name", "Example", "--prefix", "EXA", "--json");
  expect(project.exitCode).toBe(0);
  const projectId = (db.prepare("SELECT id FROM projects WHERE prefix='EXA'").get() as { id: string }).id;
  db.prepare("INSERT INTO attention_manager(tracker_id,manager,changed_at,previous) VALUES (?,?,?,NULL)").run(projectId, "thr_manager", new Date().toISOString());
  const create = (...extra: string[]) => cli("create", "--project", "EXA", "--title", "Example card", "--json", ...extra);
  const tool = async (input: unknown, threadId = "thr_manager") => {
    const result = await harness.callAgentTool("work_board_authorize_dod", input, { threadId } as never);
    const text = typeof result === "string" ? result : result.content.map(part => part.type === "text" ? part.text : "").join("");
    return { result, text, ref: /wbsr_[\w-]+/.exec(text)?.[0] };
  };
  return { bb, harness, db, cli, call, projectId, create, tool };
}

describe("DoD grant pool isolation", () => {
  it("evicts the earliest inserted DoD grant when a full pool has one expiry", async () => {
    const f = await setup();
    const request = { kind: "dod_check" as const, role: "manager", taskId: "task", id: "item", text: "item", prior: false, checked: true, detail: "https://example.com" };
    const now = Date.now();
    const refs = Array.from({ length: MAX_OUTSTANDING_GRANTS }, () => issueGrant(f.db, "thr_manager", f.projectId, request, now).reference);
    issueGrant(f.db, "thr_manager", f.projectId, request, now);
    expect(() => consumeGrant(f.db, refs[0], f.projectId, request, now, () => null)).toThrow(/unknown/);
    for (const ref of refs.slice(1)) expect(consumeGrant(f.db, ref, f.projectId, request, now, () => null)).toBe("thr_manager");
  });
  it("evicts the oldest same-project DoD grant and expires grants at their TTL", async () => {
    const f = await setup();
    const request = { kind: "dod_check" as const, role: "manager", taskId: "task", id: "item", text: "item", prior: false, checked: true, detail: "https://example.com" };
    const now = Date.now();
    const first = issueGrant(f.db, "thr_manager", f.projectId, request, now);
    for (let i = 1; i < MAX_OUTSTANDING_GRANTS; i++) issueGrant(f.db, "thr_manager", f.projectId, request, now + i);
    issueGrant(f.db, "thr_manager", f.projectId, { kind: "dod_override", taskId: "task", target: "done", reason: "accepted", source: "todo", prior: "[]", revision: 1 }, now + MAX_OUTSTANDING_GRANTS);
    expect(() => consumeGrant(f.db, first.reference, f.projectId, request, now + 100, () => null)).toThrow(/unknown/);
    expect((f.db.prepare("SELECT count(*) n FROM session_role_grants WHERE project_id=? AND json_extract(request, '$.kind') IN ('dod_check', 'dod_override')").get(f.projectId) as { n: number }).n).toBe(MAX_OUTSTANDING_GRANTS);
    const last = issueGrant(f.db, "thr_manager", "other_project", request, now);
    expect(() => consumeGrant(f.db, last.reference, "other_project", request, now + GRANT_TTL_MS, () => null)).toThrow(/expired/);
    issueGrant(f.db, "thr_manager", f.projectId, request, now + GRANT_TTL_MS + MAX_OUTSTANDING_GRANTS);
    expect((f.db.prepare("SELECT count(*) n FROM session_role_grants").get() as { n: number }).n).toBe(1);
  });
  it("keeps ordinary and other project grants when either pool fills", async () => {
    const f = await setup();
    const check = { kind: "dod_check" as const, role: "manager", taskId: "task", id: "item", text: "item", prior: false, checked: true, detail: "https://example.com" };
    const ordinary = { kind: "dod_setting" as const, projectId: f.projectId, enabled: true };
    const ordinaryRef = issueGrant(f.db, "thr_manager", f.projectId, ordinary).reference;
    const otherRef = issueGrant(f.db, "thr_manager", "other_project", check).reference;
    for (let i = 0; i < MAX_OUTSTANDING_GRANTS; i++) issueGrant(f.db, "thr_manager", f.projectId, check, Date.now() + i);
    expect(consumeGrant(f.db, ordinaryRef, f.projectId, ordinary)).toBe("thr_manager");
    expect(consumeGrant(f.db, otherRef, "other_project", check, undefined, () => null)).toBe("thr_manager");
    const checkRef = issueGrant(f.db, "thr_manager", f.projectId, check, Date.now() + 100).reference;
    for (let i = 0; i < MAX_OUTSTANDING_GRANTS; i++) issueGrant(f.db, "thr_manager", f.projectId, ordinary, Date.now() + i);
    expect(consumeGrant(f.db, checkRef, f.projectId, check, undefined, () => null)).toBe("thr_manager");
  });
});

describe("Definition of done integration", () => {
  it("rolls back a completion override and its consumed grant when the audit exceeds the archive budget", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const store = createStore(f.bb);
    store.tasks.updateProject(f.projectId, { dodEnabled: "on" });
    const task = store.tasks.createTask({ projectId: f.projectId, title: "Budget", status: "todo", dodItems: ["First"] });
    const base = cardOrdinaryBytes(f.bb, store, task.id);
    f.db.prepare("UPDATE tasks SET description=? WHERE id=?").run("x".repeat(2 * 1024 * 1024 - base), task.id);
    expect(cardOrdinaryBytes(f.bb, store, task.id)).toBe(2 * 1024 * 1024);
    const grant = await f.tool({ kind: "override", key: task.id, target: "done", reason: "accepted" });
    expect(grant.ref).toBeTruthy();
    const before = store.tasks.listComments(task.id);
    const items = f.db.prepare("SELECT * FROM task_dod_items WHERE task_id=?").all(task.id);
    await expect(f.call("updateTask", { taskId: task.id, status: "done", dodOverrideReason: "accepted", dodAuthorization: grant.ref, agentThreadId: "thr_manager" })).rejects.toThrow(/size limit/);
    expect(store.tasks.getTask(task.id)?.status).toBe("todo");
    expect(store.tasks.listComments(task.id)).toEqual(before);
    expect(f.db.prepare("SELECT * FROM task_dod_items WHERE task_id=?").all(task.id)).toEqual(items);
    const digest = (await import("node:crypto")).createHash("sha256").update(grant.ref!).digest("hex");
    expect(f.db.prepare("SELECT 1 FROM session_role_grants WHERE digest=?").get(digest)).toBeTruthy();
    f.db.prepare("UPDATE tasks SET description=substr(description,1,length(description)-1024) WHERE id=?").run(task.id);
    await f.call("updateTask", { taskId: task.id, status: "done", dodOverrideReason: "accepted", dodAuthorization: grant.ref, agentThreadId: "thr_manager" });
    expect(store.tasks.getTask(task.id)?.status).toBe("done");
    expect(f.db.prepare("SELECT 1 FROM session_role_grants WHERE digest=?").get(digest)).toBeUndefined();
  });
  it("rejects an explicitly empty override authorization without side effects", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const task = JSON.parse((await f.create("--dod-item", "unfinished")).stdout).task;
    const before = JSON.stringify(f.db.prepare("SELECT * FROM comments WHERE task_id=? ORDER BY rowid").all(task.id));
    const closures = JSON.stringify(f.db.prepare("SELECT * FROM task_closures WHERE task_id=?").all(task.id));
    await expect(f.call("updateTask", { taskId: task.id, status: "done", dodOverrideReason: "accepted", dodAuthorization: "" })).rejects.toThrow(/authorization/);
    expect((f.db.prepare("SELECT status FROM tasks WHERE id=?").get(task.id) as { status: string }).status).toBe(task.status);
    expect(JSON.stringify(f.db.prepare("SELECT * FROM comments WHERE task_id=? ORDER BY rowid").all(task.id))).toBe(before);
    expect(JSON.stringify(f.db.prepare("SELECT * FROM task_closures WHERE task_id=?").all(task.id))).toBe(closures);
  });
  it("invalidates an override after check and uncheck restores its original binding", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const task = JSON.parse((await f.create("--dod-item", "unfinished")).stdout).task;
    const item = (await f.call("dodShow", { key: task.key })).dod.items[0];
    const grant = await f.tool({ kind: "override", key: task.key, target: "done", reason: "accepted" });
    await f.call("dodSetChecked", { key: task.key, id: item.id, checked: true, detail: "https://example.com/evidence" });
    await f.call("dodSetChecked", { key: task.key, id: item.id, checked: false, detail: "retry" });
    await expect(f.call("updateTask", { taskId: task.id, status: "done", dodOverrideReason: "accepted", dodAuthorization: grant.ref })).rejects.toThrow(/unknown/);
  });
  it("invalidates an override after completion and reopening", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const task = JSON.parse((await f.create("--dod-item", "unfinished")).stdout).task;
    const grant = await f.tool({ kind: "override", key: task.key, target: "done", reason: "old" });
    await f.call("updateTask", { taskId: task.id, status: "done", dodOverrideReason: "new" });
    await f.call("updateTask", { taskId: task.id, status: "todo" });
    await expect(f.call("updateTask", { taskId: task.id, status: "done", dodOverrideReason: "old", dodAuthorization: grant.ref })).rejects.toThrow(/unknown/);
  });
  it("requires a grant on the CLI override and records the holder", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const task = JSON.parse((await f.create("--dod-item", "unfinished")).stdout).task;
    expect((await f.cli("update", task.key, "--status", "done", "--dod-override-reason", "accepted")).exitCode).not.toBe(0);
    const grant = await f.tool({ kind: "override", key: task.key, target: "done", reason: "accepted" });
    const result = await f.cli("update", task.key, "--status", "done", "--dod-override-reason", "accepted", "--dod-authorization", grant.ref!);
    expect(result.exitCode, result.stderr).toBe(0);
    const comments = f.db.prepare("SELECT author_name,body FROM comments WHERE task_id=?").all(task.id) as { author_name: string; body: string }[];
    expect(comments.some(c => c.author_name === "@thread:thr_manager" && c.body.includes("accepted"))).toBe(true);
  });
  it("requires a manager grant for sessions and records the verified holder", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const task = JSON.parse((await f.create("--dod-item", "unfinished")).stdout).task;
    const input = { taskId: task.id, status: "done", dodOverrideReason: "  accepted risk  " };
    await expect(f.call("updateTask", { ...input, agentThreadId: "thr_other" })).rejects.toThrow(/authorization/);
    await expect(f.call("updateTask", input, { kind: "plugin", pluginId: "example" })).rejects.toThrow(/authorization/);
    const grant = await f.tool({ kind: "override", key: task.key, target: "done", reason: "accepted risk" });
    expect(grant.ref).toBeTruthy();
    await f.call("updateTask", { ...input, dodAuthorization: grant.ref, agentThreadId: "thr_forged" });
    const comments = f.db.prepare("SELECT author_name,body FROM comments WHERE task_id=? ORDER BY rowid").all(task.id) as { author_name: string; body: string }[];
    expect(comments.some(c => c.author_name === "@thread:thr_manager" && c.body.includes("accepted risk"))).toBe(true);
    await f.call("updateTask", { taskId: task.id, status: "todo" });
    await expect(f.call("updateTask", { ...input, dodAuthorization: grant.ref })).rejects.toThrow();
    await f.call("updateTask", input);
  });
  it("does not attach or close a forged caller on a granted override, while ordinary attachment still works", async () => {
    const f = await setup();
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, title: "Worker", parentThreadId: "thr_parent", status: "active" }));
    const { createStore } = await import("../api");
    const store = createStore(f.bb);
    const ordinary = store.tasks.createTask({ projectId: f.projectId, title: "Ordinary" });
    await f.call("updateTask", { taskId: ordinary.id, progressNote: "Working", agentThreadId: "thr_worker", attachCaller: true });
    expect(store.tasks.getTaskThreadByThreadId(ordinary.id, "thr_worker")).toBeTruthy();
    store.tasks.updateProject(f.projectId, { dodEnabled: "on" });
    const card = store.tasks.createTask({ projectId: f.projectId, title: "Override", dodItems: ["finish"] });
    const grant = await f.tool({ kind: "override", key: card.id, target: "done", reason: "accepted" });
    await f.call("updateTask", { taskId: card.id, status: "done", dodOverrideReason: "accepted", dodAuthorization: grant.ref, agentThreadId: "thr_forged", attachCaller: true, progressNote: "Finished", priority: "high", authorName: "forged" });
    expect(store.tasks.getTaskThreadByThreadId(card.id, "thr_forged")).toBeUndefined();
    expect(f.db.prepare("SELECT ct.* FROM closure_threads ct JOIN task_closures c ON c.id=ct.closure_id WHERE c.task_id=? AND ct.thread_id=?").all(card.id, "thr_forged")).toEqual([]);
    expect(f.db.prepare("SELECT progress_updated_by FROM tasks WHERE id=?").get(card.id)).toEqual({ progress_updated_by: "@thread:thr_manager" });
    expect(store.tasks.listComments(card.id)).toEqual(expect.arrayContaining([expect.objectContaining({ authorName: "@thread:thr_manager", body: expect.stringContaining("Priority changed") })]));
  });
  it("refuses completion through update, board positioning, and initial creation", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const store = createStore(f.bb);
    store.tasks.updateProject(f.projectId, { dodEnabled: "on" });
    const task = store.tasks.createTask({ projectId: f.projectId, title: "Incomplete", dodItems: ["Finish work"] });
    expect(() => store.tasks.updateTask(task.id, { status: "done" })).toThrow(/Finish work/);
    expect(() => store.tasks.updatePosition(task.id, { status: "done" })).toThrow(/Finish work/);
    expect(() => store.tasks.createTask({ projectId: f.projectId, title: "New", status: "done", dodItems: ["Unfinished"] })).toThrow(/Unfinished/);
    expect(store.tasks.getTask(task.id)?.status).toBe(task.status);
  });
  it("refuses unchecked completion through public CLI, update RPC, and board RPC", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const task = JSON.parse((await f.create("--dod-item", "unfinished")).stdout).task;
    const comments = JSON.stringify(f.db.prepare("SELECT * FROM comments WHERE task_id=? ORDER BY rowid").all(task.id));
    const cli = await f.cli("update", task.key, "--status", "done");
    expect(cli.exitCode).not.toBe(0);
    expect(cli.stderr).toContain("unfinished");
    await expect(f.call("updateTask", { taskId: task.id, status: "done" })).rejects.toThrow(/unfinished/);
    await expect(f.call("boardMove", { taskId: task.id, status: "done" })).rejects.toThrow(/unfinished/);
    expect((f.db.prepare("SELECT status FROM tasks WHERE id=?").get(task.id) as { status: string }).status).toBe(task.status);
    expect(JSON.stringify(f.db.prepare("SELECT * FROM comments WHERE task_id=? ORDER BY rowid").all(task.id))).toBe(comments);
    expect(f.db.prepare("SELECT * FROM task_closures WHERE task_id=?").all(task.id)).toHaveLength(0);
  });
  it("rolls back a workflow reclassification and family move into completion", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const store = createStore(f.bb);
    store.tasks.updateProject(f.projectId, { dodEnabled: "on" });
    const task = store.tasks.createTask({ projectId: f.projectId, title: "Incomplete", status: "todo", dodItems: ["finish"] });
    const project = store.tasks.getProject(f.projectId)!;
    expect(() => store.tasks.updateProject(f.projectId, { workflowPolicy: { ...getWorkflowPolicy(project), closedStatuses: ["todo", "done", "canceled"] } })).toThrow(/finish/);
    expect(store.tasks.getTask(task.id)?.status).toBe("todo");
    expect(store.tasks.getProject(f.projectId)?.workflowPolicy).toEqual(project.workflowPolicy);
    const destination = store.tasks.createProject({ name: "Destination", prefix: "DST", color: "blue" });
    store.tasks.updateProject(destination.id, { workflowPolicy: { ...getWorkflowPolicy(destination), closedStatuses: ["todo", "done", "canceled"] } });
    expect(() => store.tasks.moveTaskToProject(task.id, destination.id)).toThrow(/finish/);
    expect(store.tasks.getTask(task.id)?.projectId).toBe(f.projectId);
  });
  it("refuses an already completed card moved to the same status in another tracker", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const store = createStore(f.bb);
    const root = store.tasks.createTask({ projectId: f.projectId, title: "Parent", status: "todo" });
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const child = store.tasks.createTask({ projectId: f.projectId, title: "Child", parentTaskId: root.id, status: "todo", dodItems: ["unfinished"] });
    await f.call("updateTask", { taskId: child.id, status: "done", dodOverrideReason: "accepted" });
    await f.call("updateTask", { taskId: root.id, status: "done" });
    const destination = store.tasks.createProject({ name: "Destination", prefix: "DST", color: "blue" });
    const aliases = JSON.stringify(f.db.prepare("SELECT * FROM task_key_aliases ORDER BY prefix,number").all());
    const next = store.tasks.getProject(destination.id)!.nextTaskNumber;
    const rootBefore = store.tasks.getTask(root.id);
    const childBefore = store.tasks.getTask(child.id);
    expect(() => store.tasks.moveTaskToProject(root.id, destination.id)).toThrow(/unfinished/);
    expect(store.tasks.getTask(root.id)).toEqual(rootBefore);
    expect(store.tasks.getTask(child.id)).toEqual(childBefore);
    expect(JSON.stringify(f.db.prepare("SELECT * FROM task_key_aliases ORDER BY prefix,number").all())).toBe(aliases);
    expect(store.tasks.getProject(destination.id)!.nextTaskNumber).toBe(next);
  });
  it("rolls back a status deletion that would remap an unchecked card to completion", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const store = createStore(f.bb);
    const first = store.tasks.createTask({ projectId: f.projectId, title: "First", status: "todo" });
    store.tasks.updateProject(f.projectId, { dodEnabled: "on" });
    const card = store.tasks.createTask({ projectId: f.projectId, title: "Local", status: "todo", dodItems: ["finish"] });
    const project = store.tasks.getProject(f.projectId)!;
    const before = JSON.stringify(store.tasks.listComments(card.id));
    const firstComments = JSON.stringify(store.tasks.listComments(first.id));
    const closures = JSON.stringify(f.db.prepare("SELECT * FROM task_closures ORDER BY id").all());
    expect(() => store.tasks.updateProject(project.id, { statuses: project.statuses!.filter(status => status.id !== "todo"), statusMoves: { todo: "done" } })).toThrow(/finish/);
    expect(store.tasks.getTask(card.id)?.status).toBe("todo");
    expect(store.tasks.getProject(project.id)?.statuses).toEqual(project.statuses);
    expect(JSON.stringify(store.tasks.listComments(card.id))).toBe(before);
    expect(store.tasks.getTask(first.id)?.status).toBe("todo");
    expect(JSON.stringify(store.tasks.listComments(first.id))).toBe(firstComments);
    expect(JSON.stringify(f.db.prepare("SELECT * FROM task_closures ORDER BY id").all())).toBe(closures);
  });
  it("honors custom completion and cancellation, and allows checked and legacy cards", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const store = createStore(f.bb);
    const legacy = store.tasks.createTask({ projectId: f.projectId, title: "Legacy", status: "todo" });
    store.tasks.updateProject(f.projectId, { dodEnabled: "on" });
    const card = store.tasks.createTask({ projectId: f.projectId, title: "Local", status: "todo", dodItems: ["finish"] });
    const project = store.tasks.getProject(f.projectId)!;
    store.tasks.updateProject(project.id, { workflowPolicy: { ...getWorkflowPolicy(project), doneStatus: null, closedStatuses: ["in_review", "canceled"] } });
    expect(() => store.tasks.updateTask(card.id, { status: "in_review" })).toThrow(/finish/);
    expect(store.tasks.updateTask(card.id, { status: "canceled" }).status).toBe("canceled");
    store.tasks.updateTask(card.id, { status: "todo" });
    const item = (await f.call("dodShow", { key: card.id })).dod.items[0];
    await f.call("dodSetChecked", { key: card.id, id: item.id, checked: true, detail: "https://example.com/evidence" });
    expect(store.tasks.updateTask(card.id, { status: "in_review" }).status).toBe("in_review");
    expect(store.tasks.updateTask(card.id, { title: "Updated" }).status).toBe("in_review");
    expect(store.tasks.updateTask(legacy.id, { status: "in_review" }).status).toBe("in_review");
  });
  it("enrolls only new non-epics when enabled, atomically and with replay", async () => {
    const f = await setup();
    const legacy = JSON.parse((await f.create()).stdout).task;
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    expect((await f.create()).exitCode).not.toBe(0);
    expect((await f.create(...Array(11).fill(["--dod-item", "x"]).flat())).stderr).toMatch(/split the card/);
    expect((await f.call("dodShow", { key: legacy.key })).dod).toBeNull();
    const created = JSON.parse((await f.create("--dod-item", "  first  ", "--dod-item", "second")).stdout).task;
    expect((await f.call("dodShow", { key: created.key })).dod.items.map((x: any) => x.text)).toEqual(["first", "second"]);
    const epic = await f.create("--type", "epic");
    expect(epic.exitCode).toBe(0);
    expect((await f.call("dodShow", { key: JSON.parse(epic.stdout).task.key })).dod).toBeNull();
    const input = { projectId: f.projectId, title: "Replay", dodItems: ["one"], idempotencyKey: "retry" };
    const first = await f.call("createTask", input);
    const second = await f.call("createTask", { ...input, dodItems: [] });
    expect(second.task.id).toBe(first.task.id);
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM task_dod WHERE task_id=?").get(first.task.id) as any).n).toBe(1);
  });
  it("restricts settings and changes, consumes a bound grant, and logs edits", async () => {
    const f = await setup();
    await expect(f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" }, { kind: "plugin", pluginId: "example" })).rejects.toThrow(/owner app/);
    const setting = await f.tool({ kind: "setting", projectId: f.projectId, enabled: true });
    expect(setting.ref).toBeTruthy();
    await f.call("dodSetEnabled", { projectId: f.projectId, enabled: true, authorization: setting.ref });
    const task = JSON.parse((await f.create("--dod-item", "first")).stdout).task;
    const change = { operation: "add", text: "second" };
    expect((await f.tool({ kind: "change", key: task.key, change }, "thr_other")).ref).toBeUndefined();
    const grant = await f.tool({ kind: "change", key: task.key, change });
    await expect(f.call("dodChange", { key: task.key, change, authorization: grant.ref }, { kind: "plugin", pluginId: "example" })).rejects.toThrow(/Plugin callers/);
    await f.call("dodChange", { key: task.key, change, authorization: grant.ref });
    await expect(f.call("dodChange", { key: task.key, change, authorization: grant.ref })).rejects.toThrow();
    const comments = f.db.prepare("SELECT body FROM comments WHERE task_id=? ORDER BY rowid").all(task.id) as { body: string }[];
    expect(comments.at(-1)?.body).toMatch(/^Definition of done add by @thread:thr_manager: item 2 \S+ "second"$/);
    await f.call("updateTask", { taskId: task.id, status: "in_progress" });
    await expect(f.call("dodChange", { key: task.key, change: { operation: "add", text: "third" } })).rejects.toThrow(/frozen/);
    await f.call("updateTask", { taskId: task.id, status: "todo" });
    await f.call("dodChange", { key: task.key, change: { operation: "add", text: "third" } });
  });
});

describe("Definition of done editing", () => {
  it("validates IDs and limits, records before and after, and refuses closed cards", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const task = JSON.parse((await f.create("--dod-item", "one", "--dod-item", "two")).stdout).task;
    const [a, b] = (await f.call("dodShow", { key: task.key })).dod.items;
    await expect(f.call("dodChange", { key: task.key, change: { operation: "reorder", ids: [a.id, a.id] } })).rejects.toThrow(/permutation/);
    await f.call("dodChange", { key: task.key, change: { operation: "reorder", ids: [b.id, a.id] } });
    await f.call("dodChange", { key: task.key, change: { operation: "edit", id: a.id, text: "changed" } });
    await f.call("dodChange", { key: task.key, change: { operation: "remove", id: b.id } });
    await expect(f.call("dodChange", { key: task.key, change: { operation: "remove", id: a.id } })).rejects.toThrow(/final/);
    const comments = f.db.prepare("SELECT body FROM comments WHERE task_id=? ORDER BY rowid").all(task.id) as { body: string }[];
    expect(comments.some(c => /one.*changed/.test(c.body))).toBe(true);
    for (let i = 1; i < 10; i++) await f.call("dodChange", { key: task.key, change: { operation: "add", text: `item ${i}` } });
    await expect(f.call("dodChange", { key: task.key, change: { operation: "add", text: "eleventh" } })).rejects.toThrow(/split the card/);
    await f.call("updateTask", { taskId: task.id, status: "done", dodOverrideReason: "Closing fixture" });
    await expect(f.call("dodChange", { key: task.key, change: { operation: "add", text: "no" } })).rejects.toThrow(/closed/);
  });
  it("rechecks the lead and the exact field state when spending grants", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const task = JSON.parse((await f.create("--dod-item", "one")).stdout).task;
    const linkId = createUlid();
    f.db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role,historical_lead) VALUES (?,?,?,?,?,?,?,?,?,0)").run(linkId, task.id, "thr_lead", "", "Lead", "idle", new Date().toISOString(), new Date().toISOString(), "lead");
    const change = { operation: "add", text: "two" };
    const grant = await f.tool({ kind: "change", key: task.key, change }, "thr_lead");
    expect(grant.ref).toBeTruthy();
    f.db.prepare("UPDATE task_threads SET historical_lead=1 WHERE id=?").run(linkId);
    await expect(f.call("dodChange", { key: task.key, change, authorization: grant.ref, agentThreadId: "thr_lead" })).rejects.toThrow(/no longer/);
    const manager = await f.tool({ kind: "change", key: task.key, change });
    await f.call("dodChange", { key: task.key, change: { operation: "edit", id: (await f.call("dodShow", { key: task.key })).dod.items[0].id, text: "changed" } });
    await expect(f.call("dodChange", { key: task.key, change, authorization: manager.ref })).rejects.toThrow(/changed after this authorization/);
  });
});

describe("Definition of done lifecycle", () => {
  it("freezes on approval and later drafts; returning to not-started unfreezes until re-entry", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const { createPlanStore } = await import("../plans/store");
    const store = createStore(f.bb);
    store.tasks.updateProject(f.projectId, { planning: "optional", dodEnabled: "on" });
    const task = store.tasks.createTask({ projectId: f.projectId, title: "Plan", dodItems: ["item"] });
    const plans = createPlanStore(f.db, store.tasks);
    const owner = { kind: "person" as const, threadId: null, name: "Owner" };
    plans.save({ taskId: task.id, op: "replace", baseVersion: 0, body: "# Plan\n\n## Steps\nWork.\n", summary: "Plan", author: owner });
    plans.setState(task.id, "in_review", owner);
    plans.setState(task.id, "approved", owner);
    const shown = () => f.call("dodShow", { key: task.key });
    expect((await shown()).dod.frozen).toBe(true);
    plans.save({ taskId: task.id, op: "replace", baseVersion: 1, body: "# Plan\n\n## Steps\nMore work.\n", summary: "Revise", author: owner });
    expect((await shown()).dod.frozen).toBe(true);
    store.tasks.updateTask(task.id, { status: "in_progress" });
    store.tasks.updatePosition(task.id, { status: "todo" });
    expect((await shown()).dod.frozen).toBe(false);
    plans.setState(task.id, "in_review", owner);
    plans.setState(task.id, "approved", owner);
    expect((await shown()).dod.frozen).toBe(true);
    store.tasks.updateTask(task.id, { status: "in_progress" });
    store.tasks.updatePosition(task.id, { status: "todo" });
    expect((await shown()).dod.frozen).toBe(false);
    store.tasks.updateTask(task.id, { status: "in_review" });
    expect((await shown()).dod.frozen).toBe(true);
  });
});

describe("Definition of done creation paths", () => {
  it("requires initial items for subtasks and the native create tool, preserving replay", async () => {
    const f = await setup();
    const parent = JSON.parse((await f.create()).stdout).task;
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    expect((await f.create("--parent", parent.key)).exitCode).not.toBe(0);
    expect((await f.create("--parent", parent.key, "--dod-item", "child" )).exitCode).toBe(0);
    f.db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role,historical_lead) VALUES (?,?,?,?,?,?,?,?,?,0)").run("link1", parent.id, "thr_lead", "", "Lead", "idle", new Date().toISOString(), new Date().toISOString(), "lead");
    const invoke = (dodItems?: string[]) => f.harness.callAgentTool("work_board_create_card_from_source", { sourceKey: parent.key, title: "Split", requestId: "request-example", ...(dodItems ? { dodItems } : {}) }, { threadId: "thr_lead" } as never);
    const missing = await invoke();
    expect(typeof missing === "string" ? missing : missing.isError).toBe(true);
    const created = await invoke(["split item"]);
    expect(typeof created === "string" && created.includes("Created EXA-")).toBe(true);
    const replay = await invoke(["split item"]);
    expect(typeof replay === "string" && replay.includes("already created")).toBe(true);
  });
  it("lets the manager change the setting with a one-use CLI grant", async () => {
    const f = await setup();
    const grant = await f.tool({ kind: "setting", projectId: f.projectId, enabled: true });
    expect((await f.call("config.get", { projectId: f.projectId, key: "dodEnabled" })).values.dodEnabled).toBe("off");
    await expect(f.call("config.set", { projectId: f.projectId, key: "dodEnabled", value: "on", authorization: grant.ref }, { kind: "plugin", pluginId: "example" })).rejects.toThrow(/Plugin callers/);
    const result = await f.cli("dod", "setting", "--project", "EXA", "--value", "on", "--authorization", grant.ref!);
    expect(result.exitCode, result.stderr).toBe(0);
    expect((await f.cli("dod", "setting", "--project", "EXA", "--value", "on", "--authorization", grant.ref!)).exitCode).not.toBe(0);
    expect((await f.create()).exitCode).not.toBe(0);
    expect((await f.call("config.get", { projectId: f.projectId, key: "dodEnabled" })).values.dodEnabled).toBe("on");
    const off = await f.tool({ kind: "setting", projectId: f.projectId, enabled: false });
    await f.call("config.set", { projectId: f.projectId, key: "dodEnabled", value: "off", authorization: off.ref });
    expect((await f.create()).exitCode).toBe(0);
  });
});

describe("custom Definition of done workflow", () => {
  it("uses configured status roles for work entry, board movement and status remapping", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const { workflowPolicySchema, getWorkflowPolicy } = await import("../shared/workflow-policy");
    const store = createStore(f.bb);
    const project = store.tasks.getProject(f.projectId)!;
    store.tasks.updateProject(f.projectId, {
      dodEnabled: "on",
      statuses: [...project.statuses!.slice(0, 2), { id: "queued", name: "Queued" }, ...project.statuses!.slice(2), { id: "busy", name: "Busy" }],
      workflowPolicy: workflowPolicySchema.parse({ ...getWorkflowPolicy(project), notStartedStatuses: ["backlog", "todo", "queued"], inProgressStatus: "busy" }),
    });
    const task = store.tasks.createTask({ projectId: f.projectId, title: "Custom", dodItems: ["item"] });
    const frozen = async () => (await f.call("dodShow", { key: task.key })).dod.frozen;
    store.tasks.updateTask(task.id, { status: "busy" });
    expect(await frozen()).toBe(true);
    store.tasks.updatePosition(task.id, { status: "queued" });
    expect(await frozen()).toBe(false);
    store.tasks.updateTask(task.id, { status: "in_review" });
    expect(await frozen()).toBe(true);
  });
});

describe("Definition of done persistence", () => {
  it("preserves enrollment and absence across project moves, independent of target settings", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const store = createStore(f.bb);
    const legacy = store.tasks.createTask({ projectId: f.projectId, title: "Legacy" });
    store.tasks.updateProject(f.projectId, { dodEnabled: "on" });
    const enrolled = store.tasks.createTask({ projectId: f.projectId, title: "Enrolled", dodItems: ["item"] });
    const target = store.tasks.createProject({ name: "Target", prefix: "TGT", color: "blue" });
    store.tasks.moveTaskToProject(enrolled.id, target.id);
    expect((await f.call("dodShow", { key: enrolled.id })).dod.items[0].text).toBe("item");
    store.tasks.updateProject(target.id, { dodEnabled: "on" });
    store.tasks.moveTaskToProject(legacy.id, target.id);
    expect((await f.call("dodShow", { key: legacy.id })).dod).toBeNull();
    await expect(f.call("dodChange", { key: legacy.id, change: { operation: "edit", id: "missing", text: "item" } })).rejects.toThrow(/no Definition/);
  });
  it("rejects secret items atomically and refuses archived-card edits", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const count = () => (f.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE project_id=?").get(f.projectId) as { n: number }).n;
    const before = count();
    const secret = "ghp_" + "a".repeat(36);
    const failed = await f.create("--dod-item", secret);
    expect(failed.exitCode).not.toBe(0);
    expect(failed.stderr).not.toContain(secret);
    expect(count()).toBe(before);
    const task = JSON.parse((await f.create("--dod-item", "safe")).stdout).task;
    const logs = () => (f.db.prepare("SELECT COUNT(*) AS n FROM comments WHERE task_id=?").get(task.id) as { n: number }).n;
    const old = logs();
    await expect(f.call("dodChange", { key: task.key, change: { operation: "add", text: secret } })).rejects.toThrow();
    expect(logs()).toBe(old);
    await f.call("updateTask", { taskId: task.id, status: "done", dodOverrideReason: "Closing fixture" });
    await f.call("archiveTask", { taskId: task.id, archived: true });
    await expect(f.call("dodChange", { key: task.key, change: { operation: "add", text: "later" } })).rejects.toThrow(/archived/);
  });
});

describe("Definition of done type changes", () => {
  it("refuses converting an enrolled card to an epic without losing its field or history", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const store = createStore(f.bb);
    store.tasks.updateProject(f.projectId, { dodEnabled: "on" });
    const task = store.tasks.createTask({ projectId: f.projectId, title: "Task", dodItems: ["item"] });
    const before = (await f.call("dodShow", { key: task.id })).dod;
    const history = store.tasks.listComments(task.id);
    expect(() => store.tasks.updateTask(task.id, { type: "epic" })).toThrow(/Definition of done/);
    expect(store.tasks.getTask(task.id)?.type).toBe("task");
    expect((await f.call("dodShow", { key: task.id })).dod).toEqual(before);
    expect(store.tasks.listComments(task.id)).toEqual(history);
  });
});

describe("Definition of done project moves", () => {
  it("freezes an enrolled card entering work under the destination roles, even when the status ID is unchanged", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const { workflowPolicySchema, getWorkflowPolicy } = await import("../shared/workflow-policy");
    const store = createStore(f.bb);
    const legacy = store.tasks.createTask({ projectId: f.projectId, title: "Legacy", status: "todo" });
    store.tasks.updateProject(f.projectId, { dodEnabled: "on" });
    const task = store.tasks.createTask({ projectId: f.projectId, title: "Task", status: "todo", dodItems: ["item"] });
    const target = store.tasks.createProject({ name: "Target", prefix: "TGT", color: "blue" });
    store.tasks.updateProject(target.id, { workflowPolicy: workflowPolicySchema.parse({ ...getWorkflowPolicy(target), inProgressStatus: "todo", notStartedStatuses: ["backlog"] }) });
    const before = (await f.call("dodShow", { key: task.id })).dod;
    expect(before.frozen).toBe(false);
    store.tasks.moveTaskToProject(task.id, target.id);
    const after = (await f.call("dodShow", { key: task.id })).dod;
    expect(after).toEqual({ ...before, frozen: true });
    store.tasks.moveTaskToProject(legacy.id, target.id);
    expect((await f.call("dodShow", { key: legacy.id })).dod).toBeNull();
  });
});

describe("Definition of done creation attribution", () => {
  it("attributes plugin-created lists to the verified plugin and ignores the supplied thread", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const result = await f.call("createTask", { projectId: f.projectId, title: "Plugin card", agentThreadId: "thr_forged", dodItems: ["item"] }, { kind: "plugin", pluginId: "example-plugin" });
    const row = f.db.prepare("SELECT author_name,body FROM comments WHERE task_id=? AND body LIKE 'Definition of done created%'").get(result.task.id) as { author_name: string; body: string };
    expect(row.author_name).toContain("example-plugin");
    expect(row.body).toContain("example-plugin");
    expect(row.body).not.toContain("thr_forged");
  });
  it("logs the verified CLI and native creator, and ignores a caller-supplied RPC thread ID", async () => {
    const f = await setup();
    const source = JSON.parse((await f.create()).stdout).task;
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const cliResult = await f.harness.runCli(["create", "--project", "EXA", "--title", "CLI", "--dod-item", "item", "--json"], { threadId: "thr_cli" });
    expect(cliResult.exitCode, cliResult.stderr).toBe(0);
    const cliTask = JSON.parse(cliResult.stdout).task;
    const history = (id: string) => (f.db.prepare("SELECT body FROM comments WHERE task_id=? AND body LIKE 'Definition of done created%' ORDER BY rowid").all(id) as { body: string }[]).map(row => row.body);
    expect(history(cliTask.id)).toEqual([expect.stringContaining("@thread:thr_cli")]);
    const rpc = await f.call("createTask", { projectId: f.projectId, title: "RPC", agentThreadId: "thr_forged", dodItems: ["item"] });
    expect(rpc.ok).toBe(true);
    expect(history(rpc.task.id)).toEqual([expect.stringContaining("Work Board")]);
    expect(history(rpc.task.id)[0]).not.toContain("thr_forged");
    f.db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role,historical_lead) VALUES (?,?,?,?,?,?,?,?,?,0)").run("link-native", source.id, "thr_lead", "", "Lead", "idle", new Date().toISOString(), new Date().toISOString(), "lead");
    const native = await f.harness.callAgentTool("work_board_create_card_from_source", { sourceKey: source.key, title: "Native", requestId: "attribution-example", dodItems: ["item"] }, { threadId: "thr_lead" } as never);
    expect(typeof native === "string" && native.includes("Created EXA-")).toBe(true);
    const row = f.db.prepare("SELECT id FROM tasks WHERE title='Native'").get() as { id: string };
    expect(history(row.id)).toEqual([expect.stringContaining("@thread:thr_lead")]);
  });
});

describe("Definition of done direct owner convention", () => {
  it("refuses identified CLI threads without grants and refuses plugin callers on item and setting writes", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const task = JSON.parse((await f.create("--dod-item", "one")).stdout).task;
    const cliAdd = await f.harness.runCli(["dod", "add", task.key, "--text", "two"], { threadId: "thr_lead" });
    expect(cliAdd.exitCode).not.toBe(0);
    const cliSetting = await f.harness.runCli(["config", "set", "dodEnabled", "off", "--project", "EXA"], { threadId: "thr_manager" });
    expect(cliSetting.exitCode).not.toBe(0);
    await expect(f.call("dodChange", { key: task.key, change: { operation: "add", text: "two" } }, { kind: "plugin", pluginId: "example" })).rejects.toThrow(/Plugin callers/);
    await expect(f.call("updateProject", { projectId: f.projectId, dodEnabled: "off" }, { kind: "plugin", pluginId: "example" })).rejects.toThrow(/owner app/);
    expect((await f.call("dodShow", { key: task.key })).dod.items).toHaveLength(1);
    expect((await f.call("config.get", { projectId: f.projectId, key: "dodEnabled" })).values.dodEnabled).toBe("on");
    // An input-supplied identity can only deny grantless access, never establish authority.
    for (const agentThreadId of ["thr_manager", ""]) await expect(f.call("dodChange", { key: task.key, agentThreadId, change: { operation: "add", text: "two" } })).rejects.toThrow(/authorization/);
  });
});

describe("Definition of done epic conversion", () => {
  it("refuses an epic-to-task conversion when enrollment is on and permits it when off", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const store = createStore(f.bb);
    store.tasks.updateProject(f.projectId, { dodEnabled: "on" });
    const epic = store.tasks.createTask({ projectId: f.projectId, title: "Epic", type: "epic" });
    expect(() => store.tasks.updateTask(epic.id, { type: "task" })).toThrow(/Definition of done/);
    expect(store.tasks.getTask(epic.id)?.type).toBe("epic");
    expect((await f.call("dodShow", { key: epic.id })).dod).toBeNull();
    store.tasks.updateProject(f.projectId, { dodEnabled: "off" });
    expect(store.tasks.updateTask(epic.id, { type: "task" }).type).toBe("task");
  });
});

describe("Definition of done workflow setting changes", () => {
  it("freezes newly reclassified retained statuses without unfreezing other fields", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const { workflowPolicySchema, getWorkflowPolicy } = await import("../shared/workflow-policy");
    const store = createStore(f.bb);
    const legacy = store.tasks.createTask({ projectId: f.projectId, title: "Legacy", status: "todo" });
    store.tasks.updateProject(f.projectId, { dodEnabled: "on" });
    const card = store.tasks.createTask({ projectId: f.projectId, title: "Editable", status: "todo", dodItems: ["item"] });
    const frozen = store.tasks.createTask({ projectId: f.projectId, title: "Frozen", status: "in_progress", dodItems: ["item"] });
    const backlog = store.tasks.createTask({ projectId: f.projectId, title: "Backlog", status: "backlog", dodItems: ["item"] });
    const view = async (id: string) => (await f.call("dodShow", { key: id })).dod;
    expect((await view(card.id)).frozen).toBe(false);
    expect((await view(frozen.id)).frozen).toBe(true);
    const before = store.tasks.getProject(f.projectId)!;
    store.tasks.updateProject(f.projectId, { workflowPolicy: workflowPolicySchema.parse({ ...getWorkflowPolicy(before), inProgressStatus: "todo", notStartedStatuses: ["backlog"] }) });
    expect(store.tasks.getTask(card.id)?.status).toBe("todo");
    expect((await view(card.id)).frozen).toBe(true);
    expect((await view(frozen.id)).frozen).toBe(true);
    expect((await view(backlog.id)).frozen).toBe(false);
    expect(await view(legacy.id)).toBeNull();
    store.tasks.updateProject(f.projectId, { workflowPolicy: workflowPolicySchema.parse({ ...getWorkflowPolicy(before), notStartedStatuses: ["backlog", "todo"] }) });
    expect((await view(card.id)).frozen).toBe(true);
  });
});

describe("Definition of done fresh RPC creation", () => {
  it("rejects a fresh create without items without allocating a task or writing history", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const count = (table: string) => (f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    const before = [count("tasks"), count("comments"), count("task_dod")];
    await expect(f.call("createTask", { projectId: f.projectId, title: "Missing", idempotencyKey: "fresh-request" })).rejects.toThrow(/at least one/);
    expect([count("tasks"), count("comments"), count("task_dod")]).toEqual(before);
    expect(f.db.prepare("SELECT 1 FROM task_idempotency WHERE project_id=? AND key=?").get(f.projectId, "fresh-request")).toBeUndefined();
  });
});

describe("Definition of done checks", () => {
  it("authorizes holders, records evidence and invalidates grants on text changes", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const task = JSON.parse((await f.create("--dod-item", "one", "--dod-item", "two")).stdout).task;
    const items = (await f.call("dodShow", { key: task.key })).dod.items;
    const [item, other] = items;
    for (const [thread, role] of [["thr_lead", "lead"], ["thr_executor", "executor"], ["thr_impl", "impl"], ["thr_qa", "qa"], ["thr_reader", "reader"]]) {
      f.db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role,historical_lead) VALUES (?,?,?,?,?,?,?,?,?,0)").run(createUlid(), task.id, thread, "", "Session", "idle", new Date().toISOString(), new Date().toISOString(), role);
    }
    const grant = (thread: string, checked: boolean, detail = "https://example.com/run") => f.tool({ kind: "check", key: task.key, id: item.id, checked, detail }, thread);
    expect((await grant("thr_reader", true)).ref).toBeUndefined();
    for (const thread of ["thr_lead", "thr_executor", "thr_impl", "thr_qa", "thr_manager"]) expect((await grant(thread, true)).ref).toBeTruthy();
    const args = { key: task.key, id: item.id, checked: true, detail: "https://example.com/run" };
    for (const agentThreadId of ["thr_manager", ""]) await expect(f.call("dodSetChecked", { ...args, agentThreadId })).rejects.toThrow(/authorization/);
    await expect(f.call("dodSetChecked", args, { kind: "plugin", pluginId: "example-plugin" })).rejects.toThrow(/authorization/);
    expect((await f.harness.runCli(["dod", "check", task.key, "--id", item.id, "--evidence", args.detail], { threadId: "thr_lead" })).exitCode).not.toBe(0);
    const first = await grant("thr_executor", true);
    await f.call("dodSetChecked", { ...args, authorization: first.ref, agentThreadId: "thr_forged" }, { kind: "plugin", pluginId: "example-plugin" });
    const logs = () => f.db.prepare("SELECT author_name,body FROM comments WHERE task_id=? ORDER BY rowid").all(task.id) as { author_name: string; body: string }[];
    expect(logs().at(-1)).toMatchObject({ author_name: "@thread:thr_executor", body: expect.stringContaining("example-plugin") });
    expect(logs().at(-1)!.body).not.toContain("thr_forged");
    await expect(f.call("dodSetChecked", { ...args, authorization: first.ref })).rejects.toThrow();
    const count = logs().length;
    await f.call("dodSetChecked", args);
    expect(logs()).toHaveLength(count);
    await expect(f.call("dodSetChecked", { ...args, checked: false, detail: " " })).rejects.toThrow();
    await expect(f.call("dodSetChecked", { ...args, detail: "http://example.com" })).rejects.toThrow();
    const comment = logs()[0]!;
    const commentId = (f.db.prepare("SELECT id FROM comments WHERE task_id=? ORDER BY rowid LIMIT 1").get(task.id) as {id: string}).id;
    expect(comment).toBeTruthy();
    await f.call("dodSetChecked", { ...args, checked: false, detail: "Retry" });
    await f.call("dodSetChecked", { ...args, detail: commentId });
    const stale = await grant("thr_manager", false, "retry");
    await f.call("dodChange", { key: task.key, change: { operation: "edit", id: item.id, text: "  one  " } });
    await f.call("dodChange", { key: task.key, change: { operation: "reorder", ids: [other.id, item.id] } });
    expect((await f.call("dodShow", { key: task.key })).dod.items.find((x: any) => x.id === item.id).checked).toBe(true);
    await f.call("dodSetChecked", { ...args, checked: false, detail: "retry", authorization: stale.ref });
    const staleAfterEdit = await grant("thr_manager", true);
    await f.call("dodChange", { key: task.key, change: { operation: "edit", id: item.id, text: "changed" } });
    await f.call("dodChange", { key: task.key, change: { operation: "edit", id: item.id, text: "one" } });
    expect((await f.call("dodShow", { key: task.key })).dod.items.find((x: any) => x.id === item.id).checked).toBe(false);
    await expect(f.call("dodSetChecked", { ...args, authorization: staleAfterEdit.ref })).rejects.toThrow();
    const beforeInvalid = logs().length;
    await expect(f.call("dodSetChecked", { ...args, detail: "not-a-comment" })).rejects.toThrow(/Evidence/);
    expect(logs()).toHaveLength(beforeInvalid);
    expect((await f.call("dodShow", { key: task.key })).dod.items.find((x: any) => x.id === item.id).checked).toBe(false);
    const frozen = await grant("thr_qa", true);
    await f.call("updateTask", { taskId: task.id, status: "in_progress" });
    expect((await f.call("dodShow", { key: task.key })).dod.frozen).toBe(true);
    const result = await f.harness.runCli(["dod", "check", task.key, "--id", item.id, "--evidence", args.detail, "--authorization", frozen.ref!], { threadId: "thr_qa" });
    expect(result.exitCode, result.stderr).toBe(0);
    await f.call("updateTask", { taskId: task.id, status: "backlog" });
    expect((await f.call("dodShow", { key: task.key })).dod.frozen).toBe(false);
    await f.call("dodChange", { key: task.key, change: { operation: "edit", id: item.id, text: "after work" } });
    expect((await f.call("dodShow", { key: task.key })).dod.items.find((x: any) => x.id === item.id).checked).toBe(false);
    expect(logs().at(-2)!.body).toContain("evidence invalidated");
    await f.call("dodSetChecked", args);
    await f.call("dodSetChecked", { ...args, checked: false, detail: "thawed" });
    await f.call("dodSetChecked", args);
    const revoke = await grant("thr_qa", false, "retry");
    f.db.prepare("UPDATE task_threads SET role=NULL WHERE thread_id='thr_qa'").run();
    await expect(f.call("dodSetChecked", { ...args, checked: false, detail: "retry", authorization: revoke.ref })).rejects.toThrow(/no longer/);
    const managerGrant = await grant("thr_manager", false, "retry");
    const { createStore } = await import("../api");
    const store = createStore(f.bb);
    const target = store.tasks.createProject({ name: "Target", prefix: "TGT", color: "blue" });
    store.tasks.moveTaskToProject(task.id, target.id);
    await expect(f.call("dodSetChecked", { ...args, key: task.id, checked: false, detail: "retry", authorization: managerGrant.ref })).rejects.toThrow(/authorization is unknown/);
    const legacy = store.tasks.createTask({ projectId: target.id, title: "Legacy" });
    await expect(f.call("dodSetChecked", { ...args, key: legacy.id })).rejects.toThrow(/no Definition/);
  });
});

describe("DoD grant invalidation regressions", () => {
  async function fixture() {
    const f = await setup();
    const { createStore } = await import("../api");
    const store = createStore(f.bb);
    store.tasks.updateProject(f.projectId, { dodEnabled: "on" });
    const task = store.tasks.createTask({ projectId: f.projectId, title: "Item", dodItems: ["original"] });
    const id = (await f.call("dodShow", { key: task.id })).dod.items[0].id;
    store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_worker", presetName: "Worker", title: "Worker", liveStatus: "idle" });
    const { correctRole } = await import("../session-roles/service");
    const setRole = (role: string | null) => store.transaction(() => correctRole(f.db, { task, threadId: "thr_worker", role, actor: { kind: "owner" }, store: store.tasks, path: "owner app" }));
    setRole("executor");
    const grant = (checked: boolean, detail: string, thread = "thr_manager") => f.tool({ kind: "check", key: task.id, id, checked, detail }, thread);
    const write = (checked: boolean, detail: string, authorization?: string) => f.call("dodSetChecked", { key: task.id, id, checked, detail, ...(authorization ? { authorization } : {}) });
    return { ...f, store, task, id, grant, write, setRole };
  }
  it("revokes old grants after clear and check with new evidence", async () => {
    const f = await fixture();
    await f.write(true, "https://example.com/first");
    const stale = await f.grant(false, "old reason");
    await f.write(false, "new reason");
    await f.write(true, "https://example.com/second");
    await expect(f.write(false, "old reason", stale.ref)).rejects.toThrow();
  });
  it("does not revive a grant after role loss and restoration", async () => {
    const f = await fixture();
    const stale = await f.grant(true, "https://example.com/evidence", "thr_worker");
    f.setRole(null); f.setRole("executor");
    await expect(f.write(true, "https://example.com/evidence", stale.ref)).rejects.toThrow();
  });
  it("revokes a former lead's grant when another lead takes the slot", async () => {
    const f = await fixture();
    f.setRole("lead");
    const stale = await f.grant(true, "https://example.com/evidence", "thr_worker");
    f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId: "thr_new", presetName: "Lead", title: "Lead", liveStatus: "idle" });
    const { correctRole } = await import("../session-roles/service");
    f.store.transaction(() => correctRole(f.db, { task: f.task, threadId: "thr_new", role: "lead", actor: { kind: "owner" }, store: f.store.tasks, path: "owner app" }));
    f.store.transaction(() => correctRole(f.db, { task: f.task, threadId: "thr_worker", role: "lead", actor: { kind: "owner" }, store: f.store.tasks, path: "owner app", available: true }));
    await expect(f.write(true, "https://example.com/evidence", stale.ref)).rejects.toThrow();
  });
  it("does not revive a grant after detach and reattach", async () => {
    const f = await fixture();
    const stale = await f.grant(true, "https://example.com/evidence", "thr_worker");
    const link = f.store.tasks.getTaskThreadByThreadId(f.task.id, "thr_worker")!;
    f.store.tasks.deleteTaskThread(link.id);
    f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId: "thr_worker", presetName: "Worker", title: "Worker", liveStatus: "idle" });
    f.setRole("executor");
    await expect(f.write(true, "https://example.com/evidence", stale.ref)).rejects.toThrow();
  });
  it("does not revive a grant after moving away and back", async () => {
    const f = await fixture();
    const stale = await f.grant(true, "https://example.com/evidence");
    const target = f.store.tasks.createProject({ name: "Target", prefix: "TGT", color: "blue" });
    f.store.tasks.moveTaskToProject(f.task.id, target.id);
    f.store.tasks.moveTaskToProject(f.task.id, f.projectId);
    await expect(f.write(true, "https://example.com/evidence", stale.ref)).rejects.toThrow();
  });
  it("preserves grants on no-op role and mark operations", async () => {
    const f = await fixture();
    const stale = await f.grant(true, "https://example.com/evidence", "thr_worker");
    f.setRole("executor");
    await f.write(false, "already unchecked");
    await f.write(true, "https://example.com/evidence", stale.ref);
  });
  it("rolls grant revocation back with a failed mark history write", async () => {
    const f = await fixture();
    const stale = await f.grant(true, "https://example.com/evidence");
    f.db.exec("CREATE TRIGGER reject_dod_history BEFORE INSERT ON comments BEGIN SELECT RAISE(ABORT, 'history rejected'); END");
    await expect(f.write(true, "https://example.com/other")).rejects.toThrow(/history rejected/);
    f.db.exec("DROP TRIGGER reject_dod_history");
    await f.write(true, "https://example.com/evidence", stale.ref);
  });
  it("invalidates an unchecked item's grant through edit and revert", async () => {
    const f = await fixture();
    const stale = await f.grant(true, "https://example.com/evidence");
    await f.call("dodChange", { key: f.task.id, change: { operation: "edit", id: f.id, text: "changed" } });
    await f.call("dodChange", { key: f.task.id, change: { operation: "edit", id: f.id, text: "original" } });
    await expect(f.write(true, "https://example.com/evidence", stale.ref)).rejects.toThrow();
  });
});


describe("DoD review regressions", () => {
  it("revokes an override when its open source becomes canceled while an owner question is open", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const { createStructuredStore } = await import("../structured/store");
    const store = createStore(f.bb);
    const policy = { ...getWorkflowPolicy(store.tasks.getProject(f.projectId)!), closedStatuses: ["done"], canceledStatus: "canceled" };
    store.tasks.updateProject(f.projectId, { dodEnabled: "on", workflowPolicy: policy });
    const card = store.tasks.createTask({ projectId: f.projectId, title: "Work", status: "todo", dodItems: ["finish"] });
    const structured = createStructuredStore(f.bb, store);
    await structured.handlers.createQuestion({ kind: "decision", askedByThread: null, taskId: card.id, prompt: "Proceed?", options: ["Yes", "No"], mode: "single" });
    const grant = await f.tool({ kind: "override", key: card.id, target: "done", reason: "accepted" });
    const input = { taskId: card.id, status: "done", dodOverrideReason: "accepted", dodAuthorization: grant.ref };
    await expect(f.call("updateTask", input)).rejects.toThrow(/owner question/);
    store.tasks.updateProject(f.projectId, { workflowPolicy: { ...policy, canceledStatus: "todo" } });
    await expect(f.call("updateTask", input)).rejects.toThrow(/unknown/);
    expect(store.tasks.getTask(card.id)?.status).toBe("todo");
    expect(f.db.prepare("SELECT * FROM task_closures WHERE task_id=?").all(card.id)).toHaveLength(0);
  });
  it("revokes an override when its completion target becomes canceled, but not on an unchanged policy", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const { createHash } = await import("node:crypto");
    const store = createStore(f.bb);
    const policy = { ...getWorkflowPolicy(store.tasks.getProject(f.projectId)!), closedStatuses: ["done"], canceledStatus: "canceled" };
    store.tasks.updateProject(f.projectId, { dodEnabled: "on", workflowPolicy: policy });
    const card = store.tasks.createTask({ projectId: f.projectId, title: "Work", status: "todo", dodItems: ["finish"] });
    const grant = await f.tool({ kind: "override", key: card.id, target: "done", reason: "accepted" });
    const exists = () => f.db.prepare("SELECT 1 FROM session_role_grants WHERE digest=?").get(createHash("sha256").update(grant.ref!).digest("hex"));
    store.tasks.updateProject(f.projectId, { workflowPolicy: policy });
    expect(exists()).toBeTruthy();
    store.tasks.updateProject(f.projectId, { workflowPolicy: { ...policy, doneStatus: null, canceledStatus: "done" } });
    expect(exists()).toBeUndefined();
  });
  it("keeps a manager override reusable after the owner-question gate refuses", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const { createStructuredStore } = await import("../structured/store");
    const store = createStore(f.bb);
    store.tasks.updateProject(f.projectId, { dodEnabled: "on" });
    const card = store.tasks.createTask({ projectId: f.projectId, title: "Work", status: "in_progress", dodItems: ["finish"] });
    const structured = createStructuredStore(f.bb, store);
    const question = (await structured.handlers.createQuestion({ kind: "decision", askedByThread: null, taskId: card.id, prompt: "Proceed?", options: ["Yes", "No"], mode: "single" })).question;
    const grant = await f.tool({ kind: "override", key: card.id, target: "done", reason: "accepted" });
    const input = { taskId: card.id, status: "done", dodOverrideReason: "accepted", dodAuthorization: grant.ref, agentThreadId: "thr_forged" };
    const comments = JSON.stringify(store.tasks.listComments(card.id));
    const closures = () => f.db.prepare("SELECT * FROM task_closures WHERE task_id=?").all(card.id);
    await expect(f.call("updateTask", input)).rejects.toThrow(/owner question/);
    expect(store.tasks.getTask(card.id)?.status).toBe("in_progress");
    expect(JSON.stringify(store.tasks.listComments(card.id))).toBe(comments);
    expect(closures()).toHaveLength(0);
    await structured.handlers.deleteQuestion({ questionId: question.id, revision: question.revision });
    await f.call("updateTask", input);
    expect(store.tasks.getTask(card.id)?.status).toBe("done");
  });
  it("does not revive an override after manager reassignment or workflow reclassification", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const task = JSON.parse((await f.create("--dod-item", "one")).stdout).task;
    const issue = () => f.tool({ kind: "override", key: task.id, target: "done", reason: "accepted" });
    const write = (ref?: string) => f.call("updateTask", { taskId: task.id, status: "done", dodOverrideReason: "accepted", dodAuthorization: ref });
    const first = await issue();
    await f.call("updateAttentionManager", { projectId: f.projectId, manager: "thr_other" });
    await f.call("updateAttentionManager", { projectId: f.projectId, manager: "thr_manager" });
    await expect(write(first.ref)).rejects.toThrow();
    const second = await issue();
    const { createStore } = await import("../api");
    const store = createStore(f.bb);
    const project = store.tasks.getProject(f.projectId)!;
    const policy = getWorkflowPolicy(project);
    store.tasks.updateProject(f.projectId, { workflowPolicy: { ...policy, closedStatuses: ["in_review", "done", "canceled"] } });
    store.tasks.updateProject(f.projectId, { workflowPolicy: policy });
    await expect(write(second.ref)).rejects.toThrow(/unknown/);
  });
  it("does not revive an override after moving away and back", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const task = JSON.parse((await f.create("--dod-item", "one")).stdout).task;
    const grant = await f.tool({ kind: "override", key: task.id, target: "done", reason: "accepted" });
    const { createStore } = await import("../api");
    const store = createStore(f.bb);
    const destination = store.tasks.createProject({ name: "Destination", prefix: "DST", color: "blue" });
    store.tasks.moveTaskToProject(task.id, destination.id);
    store.tasks.moveTaskToProject(task.id, f.projectId);
    await expect(f.call("updateTask", { taskId: task.id, status: "done", dodOverrideReason: "accepted", dodAuthorization: grant.ref })).rejects.toThrow(/unknown/);
  });
  it("refuses a manager grant after reassignment away and back", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const task = JSON.parse((await f.create("--dod-item", "one")).stdout).task;
    const id = (await f.call("dodShow", { key: task.id })).dod.items[0].id;
    const detail = "https://example.com/run";
    const grant = await f.tool({ kind: "check", key: task.id, id, checked: true, detail });
    await f.call("updateAttentionManager", { projectId: f.projectId, manager: "thr_other" });
    await f.call("updateAttentionManager", { projectId: f.projectId, manager: "thr_manager" });
    await expect(f.call("dodSetChecked", { key: task.id, id, checked: true, detail, authorization: grant.ref })).rejects.toThrow();
  });
  it("rejects malformed HTTPS references without changing state or history", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const task = JSON.parse((await f.create("--dod-item", "one")).stdout).task;
    const id = (await f.call("dodShow", { key: task.id })).dod.items[0].id;
    const count = () => (f.db.prepare("SELECT count(*) n FROM comments WHERE task_id=?").get(task.id) as {n: number}).n;
    const before = count();
    for (const detail of ["https:///example.com", "https://example.com/a b", "https://example.com\\evil"]) {
      await expect(f.call("dodSetChecked", { key: task.id, id, checked: true, detail })).rejects.toThrow();
      expect((await f.call("dodShow", { key: task.id })).dod.items[0].checked).toBe(false);
      expect(count()).toBe(before);
    }
  });
});

describe("structured completion refusal", () => {
  it("reports a custom completion status and leaves other workflow refusals as errors", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const store = createStore(f.bb);
    store.tasks.updateProject(f.projectId, { dodEnabled: "on" });
    const card = store.tasks.createTask({ projectId: f.projectId, title: "Example", status: "todo", dodItems: ["Finish"] });
    const project = store.tasks.getProject(f.projectId)!;
    store.tasks.updateProject(project.id, { workflowPolicy: { ...getWorkflowPolicy(project), doneStatus: null, closedStatuses: ["in_review", "canceled"] } });
    const refusal = await f.call("boardMove", { taskId: card.id, status: "in_review", reportDodRefusal: true });
    expect(refusal.error).toMatchObject({ code: "dod_incomplete", unchecked: [{ text: "Finish" }] });
    await expect(f.call("updateTask", { taskId: card.id, status: "does_not_exist", reportDodRefusal: true })).rejects.toThrow();
  });
  it("reports both moves, preserves legacy errors, and rejects a stale confirmation", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const created = await f.call("createTask", { projectId: f.projectId, title: "Example", dodItems: ["First", "Second"] });
    const id = created.task.id;
    await expect(f.call("updateTask", { taskId: id, status: "done" })).rejects.toThrow(/unchecked items/);
    await expect(f.call("boardMove", { taskId: id, status: "done" })).rejects.toThrow(/unchecked items/);
    const refusal = await f.call("updateTask", { taskId: id, status: "done", reportDodRefusal: true });
    const board = await f.call("boardMove", { taskId: id, status: "done", reportDodRefusal: true });
    expect(refusal.error.code).toBe("dod_incomplete");
    expect(refusal.error.unchecked.map((item: any) => item.text)).toEqual(["First", "Second"]);
    expect(board.error).toEqual(refusal.error);
    const item = (await f.call("dodShow", { key: id })).dod.items[0];
    await f.call("dodSetChecked", { key: id, id: item.id, checked: true, detail: "https://example.com/evidence" });
    const before = f.db.prepare("SELECT count(*) n FROM comments WHERE task_id=?").get(id);
    const changed = await f.call("updateTask", { taskId: id, status: "done", dodOverrideReason: "Accepted", expectedDodContext: refusal.error.expectedDodContext });
    expect(changed.error.code).toBe("dod_context_changed");
    expect(f.db.prepare("SELECT count(*) n FROM comments WHERE task_id=?").get(id)).toEqual(before);
    const fresh = await f.call("updateTask", { taskId: id, status: "done", reportDodRefusal: true });
    expect((await f.call("updateTask", { taskId: id, status: "done", dodOverrideReason: "Accepted", expectedDodContext: fresh.error.expectedDodContext })).ok).toBe(true);
  });
  it("rejects an override if its target or source status changed", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const card = (await f.call("createTask", { projectId: f.projectId, title: "Example", status: "todo", dodItems: ["Finish"] })).task;
    const refusal = await f.call("updateTask", { taskId: card.id, status: "done", reportDodRefusal: true });
    const changedTarget = await f.call("updateTask", { taskId: card.id, status: "in_review", dodOverrideReason: "Accepted", expectedDodContext: refusal.error.expectedDodContext });
    expect(changedTarget.error.code).toBe("dod_context_changed");
    await f.call("updateTask", { taskId: card.id, status: "in_progress" });
    const changedSource = await f.call("updateTask", { taskId: card.id, status: "done", dodOverrideReason: "Accepted", expectedDodContext: refusal.error.expectedDodContext });
    expect(changedSource.error.code).toBe("dod_context_changed");
  });
  it("rejects a confirmation after the card moves to another tracker", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const store = createStore(f.bb);
    store.tasks.updateProject(f.projectId, { dodEnabled: "on" });
    const card = store.tasks.createTask({ projectId: f.projectId, title: "Example", status: "todo", dodItems: ["Finish"] });
    const refusal = await f.call("updateTask", { taskId: card.id, status: "done", reportDodRefusal: true });
    const destination = store.tasks.createProject({ name: "Destination", prefix: "DST", color: "blue" });
    store.tasks.moveTaskToProject(card.id, destination.id);
    const before = store.tasks.listComments(card.id);
    const result = await f.call("updateTask", { taskId: card.id, status: "done", dodOverrideReason: "Accepted", expectedDodContext: refusal.error.expectedDodContext });
    expect(result.error.code).toBe("dod_context_changed");
    expect(store.tasks.getTask(card.id)?.status).toBe("todo");
    expect(store.tasks.listComments(card.id)).toEqual(before);
  });
});

describe("mark preconditions", () => {
  it("refuses an intervening item edit or mark while legacy callers still work", async () => {
    const f = await setup();
    await f.call("updateProject", { projectId: f.projectId, dodEnabled: "on" });
    const card = (await f.call("createTask", { projectId: f.projectId, title: "Example", dodItems: ["Original"] })).task;
    const item = (await f.call("dodShow", { key: card.id })).dod.items[0];
    const request = { key: card.id, id: item.id, checked: true, detail: "https://example.com/evidence", expectedItemText: item.text, expectedChecked: false };
    await f.call("dodChange", { key: card.id, change: { operation: "edit", id: item.id, text: "Changed" } });
    const before = f.db.prepare("SELECT count(*) n FROM comments WHERE task_id=?").get(card.id);
    expect((await f.call("dodSetChecked", request)).error.code).toBe("dod_item_stale");
    expect(f.db.prepare("SELECT count(*) n FROM comments WHERE task_id=?").get(card.id)).toEqual(before);
    const legacy = await f.call("dodSetChecked", { key: card.id, id: item.id, checked: true, detail: request.detail });
    expect(legacy.dod.items[0].checked).toBe(true);
    expect((await f.call("dodSetChecked", { ...request, expectedItemText: "Changed" })).error.code).toBe("dod_item_stale");
  });
});

describe("Definition of done notes", () => {
  async function card() {
    const f = await setup();
    const { createStore } = await import("../api");
    const store = createStore(f.bb).tasks;
    store.updateProject(f.projectId, { dodEnabled: "on" });
    const task = store.createTask({ projectId: f.projectId, title: "Notes", status: "todo", dodItems: ["First", "Second"] });
    const items = () => readDod(f.db, task.id)!.items;
    const ids = () => items().map(item => item.id);
    // In journal order, whatever the timestamps say.
    const journal = () => (f.db.prepare("SELECT id FROM comments WHERE task_id=? AND body LIKE 'Definition of done %' ORDER BY dod_order").all(task.id) as { id: string }[]).map(row => store.getComment(row.id)!);
    return { ...f, store, task, items, ids, journal };
  }

  it("stores only the change of each operation, and the journal restores the history", async () => {
    const f = await card();
    const change = (value: Parameters<typeof changeDod>[3]) => changeDod(f.db, f.store, f.task.id, value, "You");
    const mark = (id: string, checked: boolean, detail: string) => setDodChecked(f.db, f.store, f.task.id, id, checked, detail, "You");
    const last = () => f.journal().at(-1)!.body;
    const [first, second] = f.ids();
    mark(first!, true, "https://example.com/a");
    expect(last()).toBe(`Definition of done checked by You: item 1 ${first}; evidence: https://example.com/a`);
    mark(first!, false, "Retry");
    expect(last()).toBe(`Definition of done unchecked by You: item 1 ${first}; reason: Retry`);
    mark(first!, true, "https://example.com/b");
    change({ operation: "edit", id: first!, text: 'Say "a → b"; done' });
    expect(last()).toBe(`Definition of done edit by You: item 1 ${first} "First" → "Say \\"a → b\\"; done"`);
    expect(f.journal().at(-2)!.body).toBe(`Definition of done evidence invalidated by You: item ${first} text changed`);
    change({ operation: "add", text: "Third" });
    const third = f.ids()[2]!;
    expect(last()).toBe(`Definition of done add by You: item 3 ${third} "Third"`);
    change({ operation: "reorder", ids: [first!, third, second!] });
    expect(last()).toBe("Definition of done reorder by You: items 1, 3, 2");
    mark(third, true, "https://example.com/c");
    change({ operation: "remove", id: third });
    expect(last()).toBe(`Definition of done remove by You: item 2 ${third} "Third" (checked)`);
    change({ operation: "remove", id: second! });
    expect(last()).toBe(`Definition of done remove by You: item 2 ${second} "Second"`);
    expect(() => validateDodJournal(f.journal(), f.items())).not.toThrow();
  });

  it.each(["equal", "reversed"])("names each new mark in the feed with the text of its moment when timestamps are %s", async order => {
    const f = await card();
    const [first, second] = f.ids();
    const mark = (id: string, checked: boolean) => setDodChecked(f.db, f.store, f.task.id, id, checked, checked ? "https://example.com/p" : "Retry", "You");
    mark(first!, true);
    oldMark(f.db, f.store, f.task.id, first!, false, "Again");
    oldChange(f.db, f.store, f.task.id, { operation: "edit", id: first!, text: "First, revised" });
    mark(first!, true);
    changeDod(f.db, f.store, f.task.id, { operation: "reorder", ids: [second!, first!] }, "You");
    mark(second!, true);
    changeDod(f.db, f.store, f.task.id, { operation: "edit", id: first!, text: "First, final" }, "You");
    mark(first!, true);
    changeDod(f.db, f.store, f.task.id, { operation: "add", text: "Third" }, "You");
    changeDod(f.db, f.store, f.task.id, { operation: "remove", id: second! }, "You");
    f.journal().forEach((comment, index) => f.db.prepare("UPDATE comments SET created_at=? WHERE id=?").run(`2026-01-01T00:00:${order === "equal" ? "00" : String(59 - index)}.000Z`, comment.id));
    const listed = await f.call("listComments", { taskId: f.task.id, withRevision: true });
    const subjects = new Map(listed.comments.map((comment: { id: string; subject?: string }) => [comment.id, comment.subject]));
    expect(f.journal().filter(comment => / checked by /.test(comment.body)).map(comment => subjects.get(comment.id)))
      .toEqual(["First", "First, revised", "Second", "First, final"]);
    // Other callers keep the plain response.
    const plain = await f.call("listComments", { taskId: f.task.id });
    expect(plain.comments.some((comment: object) => "subject" in comment)).toBe(false);
  });
});

describe("adding Definition of done to a card without one", () => {
  it("creates the field on a not-started card via dod add, adds a second item, and preserves completion/freeze/export", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const { archiveRecords, captureProject, restoreProject } = await import("../archive/storage");
    const store = createStore(f.bb);
    const card = store.tasks.createTask({ projectId: f.projectId, title: "Legacy card", status: "todo" });
    const untouched = store.tasks.createTask({ projectId: f.projectId, title: "Untouched legacy", status: "todo" });
    expect((await f.call("dodShow", { key: card.key })).dod).toBeNull();

    // Non-add operations still refuse because there is no field yet.
    expect((await f.tool({ kind: "change", key: card.key, change: { operation: "edit", id: "missing", text: "x" } })).ref).toBeUndefined();
    await expect(f.call("dodChange", { key: card.key, change: { operation: "remove", id: "missing" } })).rejects.toThrow(/no Definition/);

    // Lead adds the first item through work_board_authorize_dod + bb work-board dod add.
    f.db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role,historical_lead) VALUES (?,?,?,?,?,?,?,?,?,0)").run(createUlid(), card.id, "thr_lead", "", "Lead", "idle", new Date().toISOString(), new Date().toISOString(), "lead");
    const firstGrant = await f.tool({ kind: "change", key: card.key, change: { operation: "add", text: "  First criterion  " } }, "thr_lead");
    expect(firstGrant.ref).toBeTruthy();
    const firstCli = await f.harness.runCli(["dod", "add", card.key, "--text", "First criterion", "--authorization", firstGrant.ref!], { threadId: "thr_lead" });
    expect(firstCli.exitCode, firstCli.stderr).toBe(0);
    const afterFirst = (await f.call("dodShow", { key: card.key })).dod;
    expect(afterFirst.frozen).toBe(false);
    expect(afterFirst.items).toHaveLength(1);
    expect(afterFirst.items[0].text).toBe("First criterion");
    expect(afterFirst.items[0].checked).toBe(false);

    // Second item is added the same way.
    const secondGrant = await f.tool({ kind: "change", key: card.key, change: { operation: "add", text: "Second criterion" } }, "thr_lead");
    expect(secondGrant.ref).toBeTruthy();
    const secondCli = await f.harness.runCli(["dod", "add", card.key, "--text", "Second criterion", "--authorization", secondGrant.ref!], { threadId: "thr_lead" });
    expect(secondCli.exitCode, secondCli.stderr).toBe(0);
    const afterSecond = (await f.call("dodShow", { key: card.key })).dod;
    expect(afterSecond.items.map((x: any) => x.text)).toEqual(["First criterion", "Second criterion"]);

    const journal = (f.db.prepare("SELECT id FROM comments WHERE task_id=? AND body LIKE 'Definition of done %' ORDER BY dod_order").all(card.id) as { id: string }[]).map(row => store.tasks.getComment(row.id)!);
    expect(journal.map(c => c.body)).toEqual([
      'Definition of done created by @thread:thr_lead: ["First criterion"]',
      expect.stringMatching(/^Definition of done add by @thread:thr_lead: item 2 \S+ "Second criterion"$/),
    ]);
    expect(() => validateDodJournal(journal, afterSecond.items)).not.toThrow();

    // Freezes when entering work and unfreezes on return to not-started.
    await f.call("updateTask", { taskId: card.id, status: "in_progress" });
    expect((await f.call("dodShow", { key: card.key })).dod.frozen).toBe(true);
    await expect(f.call("dodChange", { key: card.key, change: { operation: "add", text: "Third" } })).rejects.toThrow(/frozen/);
    await f.call("updateTask", { taskId: card.id, status: "todo" });
    expect((await f.call("dodShow", { key: card.key })).dod.frozen).toBe(false);

    // Blocks closing while items are unchecked; closes once checked. Untouched legacy card closes as before.
    await expect(f.call("updateTask", { taskId: card.id, status: "done" })).rejects.toThrow(/unchecked items/);
    for (const item of afterSecond.items) {
      await f.call("dodSetChecked", { key: card.key, id: item.id, checked: true, detail: "https://example.com/proof" });
    }
    await f.call("updateTask", { taskId: card.id, status: "done" });
    expect(store.tasks.getTask(card.id)?.status).toBe("done");
    await f.call("updateTask", { taskId: untouched.id, status: "done" });
    expect(store.tasks.getTask(untouched.id)?.status).toBe("done");

    // Exports and imports cleanly.
    const captured = captureProject(f.bb, store, f.projectId);
    const exportedCard = captured.records.find(r => r.task.id === card.id)!;
    expect(exportedCard.definitionOfDone?.items.map(i => i.text)).toEqual(["First criterion", "Second criterion"]);
    const { createFakePluginHost } = await import("@get-bb/plugin-sdk/testing");
    const { default: plugin } = await import("../server");
    const targetHost = createFakePluginHost({ pluginId: "work-board" });
    await plugin(targetHost.bb);
    const targetStore = (await import("../api")).createStore(targetHost.bb);
    restoreProject(targetHost.bb, targetStore, { manifest: captured.manifest, records: await archiveRecords(store, captured, async () => {}) }, new Map(), true);
    expect(((await targetHost.harness.callRpc("dodShow", { key: card.id })) as any).dod.items.map((x: any) => x.text)).toEqual(["First criterion", "Second criterion"]);
  });

  it("allows manager and owner to add the first item and refuses unauthorized callers", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const store = createStore(f.bb);
    const managerCard = store.tasks.createTask({ projectId: f.projectId, title: "Manager card", status: "backlog" });
    const ownerCard = store.tasks.createTask({ projectId: f.projectId, title: "Owner card", status: "backlog" });
    for (const [thread, role] of [["thr_executor", "executor"], ["thr_qa", "qa"], ["thr_reader", "reader"], ["thr_former_lead", "lead"]]) {
      f.db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role,historical_lead) VALUES (?,?,?,?,?,?,?,?,?,?)").run(createUlid(), managerCard.id, thread, "", "Session", "idle", new Date().toISOString(), new Date().toISOString(), role, role === "lead" ? 1 : 0);
    }
    for (const thread of ["thr_executor", "thr_qa", "thr_reader", "thr_former_lead", "thr_other"]) {
      const denied = await f.tool({ kind: "change", key: managerCard.key, change: { operation: "add", text: "Nope" } }, thread);
      expect(denied.ref).toBeUndefined();
      expect(denied.text).toMatch(/Only the project manager or available current lead/);
    }
    expect((await f.harness.runCli(["dod", "add", managerCard.key, "--text", "Nope"], { threadId: "thr_manager" })).exitCode).not.toBe(0);
    await expect(f.call("dodChange", { key: managerCard.key, change: { operation: "add", text: "Nope" } }, { kind: "plugin", pluginId: "example" })).rejects.toThrow(/Plugin callers/);
    expect((await f.call("dodShow", { key: managerCard.key })).dod).toBeNull();

    // Project manager succeeds via grant + CLI.
    const grant = await f.tool({ kind: "change", key: managerCard.key, change: { operation: "add", text: "Manager item" } });
    expect(grant.ref).toBeTruthy();
    const res = await f.harness.runCli(["dod", "add", managerCard.key, "--text", "Manager item", "--authorization", grant.ref!], { threadId: "thr_manager" });
    expect(res.exitCode, res.stderr).toBe(0);
    expect((await f.call("dodShow", { key: managerCard.key })).dod.items.map((x: any) => x.text)).toEqual(["Manager item"]);

    // Owner succeeds directly via RPC without a grant.
    const ownerRes = await f.call("dodChange", { key: ownerCard.key, change: { operation: "add", text: "Owner item" } });
    expect(ownerRes.dod.frozen).toBe(false);
    expect(ownerRes.dod.items.map((x: any) => x.text)).toEqual(["Owner item"]);
  });

  it("allows creation in planning before approval, freezes on approval, and rejects stale grants", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const { createPlanStore } = await import("../plans/store");
    const store = createStore(f.bb);
    store.tasks.updateProject(f.projectId, { planning: "optional" });
    const card = store.tasks.createTask({ projectId: f.projectId, title: "Planned card", status: "planning" });
    const plans = createPlanStore(f.db, store.tasks);
    const owner = { kind: "person" as const, threadId: null, name: "Owner" };
    plans.save({ taskId: card.id, op: "replace", baseVersion: 0, body: "# Plan\n\n## Steps\nWork.\n", summary: "v1", author: owner });

    // Stale grant prepared before another actor adds the first item is rejected.
    const stale = await f.tool({ kind: "change", key: card.key, change: { operation: "add", text: "Concurrent" } });
    expect(stale.ref).toBeTruthy();
    await f.call("dodChange", { key: card.key, change: { operation: "add", text: "In planning" } });
    expect((await f.call("dodShow", { key: card.key })).dod.frozen).toBe(false);
    await expect(f.call("dodChange", { key: card.key, change: { operation: "add", text: "Concurrent" }, authorization: stale.ref })).rejects.toThrow(/changed after this authorization/);

    // Approving the plan freezes the newly created field.
    plans.setState(card.id, "in_review", owner);
    plans.setState(card.id, "approved", owner);
    expect((await f.call("dodShow", { key: card.key })).dod.frozen).toBe(true);
    await expect(f.call("dodChange", { key: card.key, change: { operation: "add", text: "After approval" } })).rejects.toThrow(/frozen/);
  });

  it("refuses creation with a named reason on started, closed, archived, approved-plan, exempted, and epic cards", async () => {
    const f = await setup();
    const { createStore } = await import("../api");
    const { createPlanStore } = await import("../plans/store");
    const { writeExemption } = await import("../plan-exemption/record");
    const store = createStore(f.bb);
    store.tasks.updateProject(f.projectId, { planning: "optional", planExemptionPolicy: "manager" });
    const plans = createPlanStore(f.db, store.tasks);
    const owner = { kind: "person" as const, threadId: null, name: "Owner" };

    const started = store.tasks.createTask({ projectId: f.projectId, title: "Started", status: "in_progress" });
    const closed = store.tasks.createTask({ projectId: f.projectId, title: "Closed", status: "done" });
    const archived = store.tasks.createTask({ projectId: f.projectId, title: "Archived", status: "done" });
    await f.call("archiveTask", { taskId: archived.id, archived: true });
    const approved = store.tasks.createTask({ projectId: f.projectId, title: "Approved plan", status: "todo" });
    plans.save({ taskId: approved.id, op: "replace", baseVersion: 0, body: "# Plan\n\n## Steps\nWork.\n", summary: "v1", author: owner });
    plans.setState(approved.id, "in_review", owner);
    plans.setState(approved.id, "approved", owner);
    const postApprovalDraft = store.tasks.createTask({ projectId: f.projectId, title: "Post-approval draft", status: "todo" });
    plans.save({ taskId: postApprovalDraft.id, op: "replace", baseVersion: 0, body: "# Plan\n\n## Steps\nWork.\n", summary: "v1", author: owner });
    plans.setState(postApprovalDraft.id, "in_review", owner);
    plans.setState(postApprovalDraft.id, "approved", owner);
    plans.save({ taskId: postApprovalDraft.id, op: "replace", baseVersion: 1, body: "# Plan\n\n## Steps\nMore.\n", summary: "v2", author: owner });
    const exempted = store.tasks.createTask({ projectId: f.projectId, title: "Exempted", status: "todo" });
    writeExemption(f.db, exempted.id, { reason: "Small fix", byThreadId: "thr_manager", at: new Date().toISOString() });
    const epic = store.tasks.createTask({ projectId: f.projectId, title: "Epic", type: "epic", status: "backlog" });

    // Grant prepared while eligible still refuses and rolls back if card moves to started before execution.
    const moved = store.tasks.createTask({ projectId: f.projectId, title: "Moved", status: "todo" });
    const grantBeforeMove = await f.tool({ kind: "change", key: moved.key, change: { operation: "add", text: "Late" } });
    expect(grantBeforeMove.ref).toBeTruthy();
    await f.call("updateTask", { taskId: moved.id, status: "in_progress" });
    const movedCli = await f.harness.runCli(["dod", "add", moved.key, "--text", "Late", "--authorization", grantBeforeMove.ref!], { threadId: "thr_manager" });
    expect(movedCli.exitCode).not.toBe(0);
    expect(movedCli.stderr).toMatch(/started/);
    expect((await f.call("dodShow", { key: moved.key })).dod).toBeNull();

    for (const [card, pattern] of [
      [started, /started/],
      [closed, /closed/],
      [archived, /archived/],
      [approved, /approved plan/],
      [postApprovalDraft, /approved plan/],
      [exempted, /plan exemption/],
      [epic, /epic/i],
    ] as const) {
      const toolRes = await f.tool({ kind: "change", key: card.key, change: { operation: "add", text: "Item" } });
      expect(toolRes.ref).toBeUndefined();
      expect(toolRes.text).toMatch(pattern);
      await expect(f.call("dodChange", { key: card.key, change: { operation: "add", text: "Item" } })).rejects.toThrow(pattern);
      expect((await f.call("dodShow", { key: card.key })).dod).toBeNull();
    }
  });
});
