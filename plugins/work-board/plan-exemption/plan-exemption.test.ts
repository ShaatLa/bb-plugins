import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { PLAN_EXEMPTION_AUTHORIZE_TOOL } from "./service";
import { SESSION_ROLE_AUTHORIZE_TOOL } from "../session-roles/tool";
import { planExemptionActive } from "./record";
import { createTasksStore } from "../db";
import { createPlanStore } from "../plans/store";

afterEach(() => vi.useRealTimers());

const MANAGER = "thr_manager";
const LEAD = "thr_lead";
const OTHER = "thr_other";
const GATE = { kind: "plugin", pluginId: "spawn-gate" } as const;
const PLAN = "# Plan\n\n## Steps\nDo it.\n";
const text = (result: unknown) => (typeof result === "string" ? result : (result as { content: { text: string }[] }).content[0]!.text);
const refused = (result: unknown) => typeof result !== "string" && (result as { isError?: boolean }).isError === true;

async function setup(policy: "off" | "manager" | "lead_or_manager" = "lead_or_manager") {
  const host = createFakePluginHost({ pluginId: "work-board" });
  const { bb, harness } = host;
  const gone = new Set<string>();
  // A host read that stays pending until the test lets it answer.
  const holds = new Map<string, Promise<void>>();
  const reads: string[] = [];
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    reads.push(threadId);
    await holds.get(threadId);
    if (gone.has(threadId)) throw Object.assign(new Error("gone"), { code: "thread_not_found" });
    return makeThreadResponse({ id: threadId, title: `Session ${threadId}` });
  });
  harness.sdk.stub("threads.queuedMessages.list", async () => []);
  harness.sdk.stub("threads.send", async () => undefined);
  await plugin(bb);
  const db = bb.storage.database();
  const cli = (...argv: string[]) => harness.runCli(argv);
  const ok = async (...argv: string[]) => {
    const result = await cli(...argv);
    expect(result, result.stderr + result.stdout).toMatchObject({ exitCode: 0 });
    return result.stdout;
  };
  const fails = async (...argv: string[]) => {
    const result = await cli(...argv);
    expect(result.exitCode, result.stdout).not.toBe(0);
    return result.stderr + result.stdout;
  };
  const call = (method: string, input: unknown, caller?: { kind: "plugin"; pluginId: string }) =>
    harness.callRpc(method, input, caller ? { experimental_caller: caller } : undefined) as Promise<any>;
  const row = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...args) as any[];
  const projectOf = (prefix: string) => (row("SELECT id FROM projects WHERE prefix=?", prefix)[0] as { id: string }).id;
  const taskId = (key: string) => (row("SELECT t.id FROM tasks t JOIN projects p ON p.id=t.project_id WHERE p.prefix || '-' || t.number = ?", key)[0] as { id: string }).id;
  await ok("project", "create", "--name", "Example", "--prefix", "EXA");
  const projectId = projectOf("EXA");
  await call("updateProject", { projectId, planning: "required", planExemptionPolicy: policy });
  db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, ?, ?, NULL)").run(projectId, MANAGER, new Date().toISOString());
  const card = async (title: string) => {
    const created = JSON.parse(await ok("create", "--project", "EXA", "--title", title, "--status", "todo", "--json"));
    return created.task.key as string;
  };
  const authorize = async (params: Record<string, unknown>, threadId = MANAGER) => {
    const result = await harness.callAgentTool(PLAN_EXEMPTION_AUTHORIZE_TOOL, params, { threadId } as never);
    return { result, reference: /wbsr_[\w-]+/.exec(text(result))?.[0] };
  };
  const setCmd = (key: string, reference: string | undefined, reason = "small change") => cli("plan", "exemption", key, "--set", "--reason", reason, ...(reference ? ["--authorization", reference] : []));
  const clearCmd = (key: string, reference: string | undefined, reason = "plan written elsewhere") => cli("plan", "exemption", key, "--clear", "--reason", reason, ...(reference ? ["--authorization", reference] : []));
  const exempt = async (key: string, threadId = MANAGER, reason = "small change") => {
    const { result, reference } = await authorize({ key, enabled: true, reason }, threadId);
    expect(refused(result), text(result)).toBe(false);
    const done = await setCmd(key, reference, reason);
    expect(done, done.stderr).toMatchObject({ exitCode: 0 });
  };
  const history = (key: string) => row("SELECT body FROM comments WHERE task_id=? AND kind='system' AND body LIKE 'Plan exemption%' ORDER BY rowid", taskId(key)).map((entry) => entry.body as string);
  const stored = (key: string) => row("SELECT reason, by_thread_id FROM task_plan_exemptions WHERE task_id=?", taskId(key));
  const status = (key: string) => (row("SELECT status FROM tasks WHERE id=?", taskId(key))[0] as { status: string }).status;
  const setLead = async (key: string, threadId: string) => call("taskThreadsAttach", { taskId: taskId(key), threadId, role: "lead" }, GATE);
  const setPolicy = (value: string) => call("updateProject", { projectId, planExemptionPolicy: value });
  return { host, bb, harness, db, cli, ok, fails, call, row, projectId, taskId, card, authorize, setCmd, clearCmd, exempt, history, stored, status, gone, holds, reads, setLead, setPolicy, projectOf };
}

describe("plan exemption", () => {
  it("repairs an old open episode on startup before serving a list or owner check", async () => {
    const f = await setup("manager");
    const key = await f.card("Small change");
    const control = await f.card("Control");
    await f.call("updateProject", { projectId: f.projectId, planning: "optional" });
    await f.ok("update", key, "--status", "in_progress");
    await f.ok("update", control, "--status", "in_progress");
    await f.call("updateProject", { projectId: f.projectId, planning: "required" });
    await f.exempt(key);
    const episode = f.row("SELECT id FROM plan_debt_episodes WHERE task_id=?", f.taskId(key))[0].id;
    f.db.prepare("UPDATE plan_debt_episodes SET ended_at=NULL WHERE id=?").run(episode);
    f.db.prepare("INSERT INTO plan_debt_events(episode_id, trigger, created_at) VALUES (?, '24h', ?)").run(episode, new Date().toISOString());
    const restarted = createFakePluginHost({ pluginId: "work-board" });
    const bb = { ...restarted.bb, storage: { ...restarted.bb.storage, database: () => f.db } };
    await plugin(bb);
    const result = await restarted.harness.runCli(["list", "--plan-debt", "--json"]);
    expect(result.exitCode).toBe(0);
    const listed = JSON.parse(result.stdout);
    expect(listed.tasks.map((item: { key: string }) => item.key)).toEqual([control]);
    expect(f.row("SELECT * FROM plan_debt_events WHERE episode_id=?", episode)).toHaveLength(1);
    const check = await restarted.harness.callRpc("createQuestion", { taskId: f.taskId(key), kind: "check", prompt: "Verified?", options: [], mode: "single" }) as any;
    expect(check.question.kind).toBe("check");
  });
  it("closes debt on exemption and reopens a fresh episode when the policy is disabled or the exemption cleared", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = await setup("manager");
    const key = await f.card("Small change");
    await f.call("updateProject", { projectId: f.projectId, planning: "optional" });
    await f.ok("update", key, "--status", "in_progress");
    await f.call("updateProject", { projectId: f.projectId, planning: "required" });
    const episodes = () => f.row("SELECT id, since, ended_at FROM plan_debt_episodes WHERE task_id=? ORDER BY id", f.taskId(key));
    expect(episodes()).toHaveLength(1);
    expect(await f.ok("show", key)).toMatch(/Plan debt/);
    await f.exempt(key);
    expect(episodes()[0].ended_at).not.toBeNull();
    expect(await f.ok("show", key)).not.toMatch(/Plan debt/);
    expect(await f.ok("list", "--plan-debt")).not.toContain(key);
    const meta = await f.call("listTaskCardMeta", { taskIds: [f.taskId(key)] });
    expect(JSON.stringify(meta)).not.toContain("plan-debt");
    const check = await f.call("createQuestion", { taskId: f.taskId(key), kind: "check", prompt: "Verified?", options: [], mode: "single" });
    expect(check.question.kind).toBe("check");
    vi.setSystemTime(Date.now() + 60_000);
    const policySince = new Date().toISOString();
    await f.setPolicy("off");
    expect(episodes()).toHaveLength(2);
    expect(episodes()[1].ended_at).toBeNull();
    expect(episodes()[1].since).toBe(policySince);
    await f.setPolicy("manager");
    expect(episodes()[1].ended_at).not.toBeNull();
    const { reference } = await f.authorize({ key, enabled: false, reason: "plan written elsewhere" });
    vi.setSystemTime(Date.now() + 60_000);
    const clearSince = new Date().toISOString();
    expect((await f.clearCmd(key, reference)).exitCode).toBe(0);
    expect(episodes()).toHaveLength(3);
    expect(episodes()[2].ended_at).toBeNull();
    expect(episodes()[2].since).toBe(clearSince);
  });
  it("opens debt when the first draft is saved on an exempt in-work card and closes it on approval", async () => {
    const f = await setup("manager");
    const key = await f.card("Small change");
    await f.exempt(key);
    await f.ok("update", key, "--status", "in_progress");
    const taskId = f.taskId(key);
    const plans = createPlanStore(f.db, createTasksStore(f.db));
    const owner = { kind: "person" as const, threadId: null, name: "Owner" };
    plans.save({ taskId, op: "replace", baseVersion: 0, body: PLAN, summary: "Plan", author: owner });
    expect(f.status(key)).toBe("in_progress");
    expect(f.stored(key)).toEqual([]);
    const episodes = () => f.row("SELECT since, ended_at FROM plan_debt_episodes WHERE task_id=?", taskId);
    expect(episodes()).toHaveLength(1);
    expect(episodes()[0].ended_at).toBeNull();
    plans.setState(taskId, "approved", owner);
    expect(episodes()[0].ended_at).not.toBeNull();
  });
  it("keeps today's refusal with the policy off, and a card without a record is refused as before", async () => {
    const f = await setup("off");
    const key = await f.card("Quick fix");
    expect(await f.fails("update", key, "--status", "in_progress")).toMatch(/has no plan; with planning required a card enters In Progress only after its plan is approved/);
    const { result } = await f.authorize({ key, enabled: true, reason: "small change" });
    expect(refused(result)).toBe(true);
    expect(text(result)).toMatch(/exemptions are off/);
    const config = JSON.parse(await f.ok("config", "get", "planExemptionPolicy", "--project", "EXA", "--json"));
    expect(JSON.stringify(config)).toContain("off");
    // The owner's setting is not an agent's.
    expect(await f.fails("config", "set", "planExemptionPolicy", "manager", "--project", "EXA")).toMatch(/owner in the project settings/);
    expect(f.row("SELECT plan_exemption_policy AS p FROM projects")[0].p).toBe("off");
    // A card without a record under an enabled policy keeps the refusal too.
    await f.setPolicy("manager");
    expect(await f.fails("update", key, "--status", "in_review")).toMatch(/only after its plan is approved/);
  });

  it("lets an exempt card enter marked open statuses while closed statuses keep their rules", async () => {
    const f = await setup("manager");
    const listed = JSON.parse((f.row("SELECT statuses FROM projects WHERE id=?", f.projectId)[0] as { statuses: string }).statuses) as { id: string }[];
    await f.call("updateProject", { projectId: f.projectId, statuses: [...listed.slice(0, listed.findIndex((entry) => entry.id === "done")), { id: "in_testing", name: "Testing", requiresApprovedPlan: true }, ...listed.slice(listed.findIndex((entry) => entry.id === "done"))] });
    const key = await f.card("Quick fix");
    await f.exempt(key);
    expect(f.history(key)).toEqual([`Plan exemption set on ${key} by @thread:${MANAGER} (manager): small change`]);
    expect(f.status(key)).toBe("todo"); // recording alone moves nothing
    const shown = JSON.parse(await f.ok("show", key, "--json"));
    expect(shown.task.planExemption).toMatchObject({ reason: "small change", byThreadId: MANAGER, active: true });
    expect(await f.ok("show", key)).toMatch(/Plan exemption\s+active · small change · @thread:thr_manager/);
    // The app's move goes through the same shared check as the CLI and the automated movers.
    await f.call("updateTask", { taskId: f.taskId(key), status: "in_progress", authorName: "You" });
    await f.ok("update", key, "--status", "in_review");
    // A marked open status is admitted; a closed status retains its gate.
    const other = await f.card("Another fix");
    await f.exempt(other);
    const closed = await f.card("Closed target");
    await f.exempt(closed);
    expect(await f.fails("update", closed, "--status", "done")).toMatch(/enters Done only after its plan is approved/);
    await f.ok("update", other, "--status", "in_testing");
    expect(f.status(other)).toBe("in_testing");
  });

  it("gates marked open destinations for ordinary, approved, exempt and inactive cards", async () => {
    const f = await setup("manager");
    const listed = JSON.parse(f.row("SELECT statuses FROM projects WHERE id=?", f.projectId)[0].statuses) as { id: string }[];
    const at = listed.findIndex((entry) => entry.id === "done");
    const statuses = [...listed.slice(0, at), { id: "in_testing", name: "Testing", requiresApprovedPlan: true }, { id: "custom", name: "Custom", requiresApprovedPlan: true }, ...listed.slice(at)];
    await f.call("updateProject", { projectId: f.projectId, statuses });
    const before = f.row("SELECT statuses FROM projects WHERE id=?", f.projectId)[0].statuses;
    for (const target of ["in_testing", "custom"]) {
      const ordinary = await f.card(`Ordinary ${target}`);
      expect(await f.fails("update", ordinary, "--status", target)).toMatch(/only after its plan is approved/);
      const plans = createPlanStore(f.db, createTasksStore(f.db));
      const owner = { kind: "person" as const, threadId: null, name: "Owner" };
      plans.save({ taskId: f.taskId(ordinary), op: "replace", baseVersion: 0, body: PLAN, summary: "Plan", author: owner });
      plans.setState(f.taskId(ordinary), "approved", owner);
      await f.ok("update", ordinary, "--status", target);
      const exempt = await f.card(`Exempt ${target}`);
      await f.exempt(exempt);
      await f.call("updateTask", { taskId: f.taskId(exempt), status: target, authorName: "You" });
      expect(f.status(exempt)).toBe(target);
      const inactive = await f.card(`Inactive ${target}`);
      await f.exempt(inactive);
      await f.setPolicy("off");
      expect(await f.fails("update", inactive, "--status", target)).toMatch(/only after its plan is approved/);
      await f.setPolicy("manager");
    }
    expect(f.row("SELECT statuses FROM projects WHERE id=?", f.projectId)[0].statuses).toBe(before);
  });

  it("keeps the agent Done review gate after an exempt entry to Testing", async () => {
    const f = await setup("manager");
    const listed = JSON.parse(f.row("SELECT statuses FROM projects WHERE id=?", f.projectId)[0].statuses) as { id: string }[];
    const at = listed.findIndex((entry) => entry.id === "done");
    await f.call("updateProject", { projectId: f.projectId, statuses: [...listed.slice(0, at), { id: "in_testing", name: "Testing", requiresApprovedPlan: true }, ...listed.slice(at)], doneRequiresReview: "on", doneFromStatuses: ["in_testing"], dodEnabled: "on" });
    const key = JSON.parse(await f.ok("create", "--project", "EXA", "--title", "Quick fix", "--status", "todo", "--dod-item", "Finished", "--json")).task.key as string;
    const item = (await f.call("dodShow", { key })).dod.items[0];
    await f.call("dodSetChecked", { key, id: item.id, checked: true, detail: "https://example.com/evidence" });
    await f.exempt(key);
    await f.ok("update", key, "--status", "in_testing");
    await expect(f.call("updateTask", { taskId: f.taskId(key), status: "done", agentThreadId: "thr_agent" })).rejects.toThrow(/no approving review/);
    expect(f.status(key)).toBe("in_testing");
  });

  it("makes the record inactive with the policy off, reactivates it only while the card has no plan, and refuses a set under a disabled policy", async () => {
    const f = await setup("manager");
    const key = await f.card("Quick fix");
    await f.exempt(key);
    await f.setPolicy("off");
    expect(JSON.parse(await f.ok("show", key, "--json")).task.planExemption.active).toBe(false);
    expect(await f.fails("update", key, "--status", "in_progress")).toMatch(/only after its plan is approved/);
    await f.setPolicy("manager");
    await f.ok("update", key, "--status", "in_progress");
    // A disabled policy neither issues nor accepts a set; the manager may still clear the dormant record.
    const second = await f.card("Second fix");
    await f.setPolicy("off");
    expect(text((await f.authorize({ key: second, enabled: true, reason: "small change" })).result)).toMatch(/exemptions are off/);
    await f.setPolicy("manager");
    const { reference } = await f.authorize({ key: second, enabled: true, reason: "small change" });
    await f.setPolicy("off");
    expect(await f.setCmd(second, reference)).toMatchObject({ exitCode: 1 });
    expect(f.stored(second)).toEqual([]);
    const { result, reference: clearRef } = await f.authorize({ key, enabled: false, reason: "dormant" });
    expect(refused(result), text(result)).toBe(false);
    expect(await f.clearCmd(key, clearRef, "dormant")).toMatchObject({ exitCode: 0 });
    expect(f.stored(key)).toEqual([]);
  });

  it("lets the exact current lead act under lead_or_manager, with the host's word that the session is available", async () => {
    const f = await setup("lead_or_manager");
    const key = await f.card("Quick fix");
    // Nobody but the manager and the card's lead; a session with no role is neither.
    expect(refused((await f.authorize({ key, enabled: true, reason: "small change" }, OTHER)).result)).toBe(true);
    await f.setLead(key, LEAD);
    f.gone.add(LEAD);
    expect(text((await f.authorize({ key, enabled: true, reason: "small change" }, LEAD)).result)).toMatch(/does not confirm that this lead session is available/);
    f.gone.delete(LEAD);
    await f.exempt(key, LEAD);
    expect(f.stored(key)).toEqual([{ reason: "small change", by_thread_id: LEAD }]);
    expect(f.history(key)[0]).toMatch(new RegExp(`by @thread:${LEAD} \\(lead\\)`));
    // Under the manager-only policy the lead holds nothing.
    await f.setPolicy("manager");
    expect(text((await f.authorize({ key, enabled: false, reason: "done" }, LEAD)).result)).toMatch(/not the manager of the project/);
  });

  it("refuses a grant after the lead was replaced or became unavailable, and the new lead acts instead", async () => {
    const f = await setup("lead_or_manager");
    const key = await f.card("Quick fix");
    await f.setLead(key, LEAD);
    const { reference } = await f.authorize({ key, enabled: true, reason: "small change" }, LEAD);
    await f.setLead(key, "thr_lead2"); // LEAD becomes a former lead
    const late = await f.setCmd(key, reference);
    expect(late.exitCode).not.toBe(0);
    expect(late.stderr + late.stdout).toMatch(/no longer holds/);
    expect(refused((await f.authorize({ key, enabled: true, reason: "small change" }, LEAD)).result)).toBe(true);
    await f.exempt(key, "thr_lead2");
    expect(f.stored(key)[0].by_thread_id).toBe("thr_lead2");
    // The host stops confirming the lead between the grant and the write.
    const second = await f.card("Second fix");
    await f.setLead(second, LEAD);
    const prepared = await f.authorize({ key: second, enabled: true, reason: "small change" }, LEAD);
    f.gone.add(LEAD);
    expect(await f.setCmd(second, prepared.reference)).toMatchObject({ exitCode: 1 });
    expect(f.stored(second)).toEqual([]);
    f.gone.delete(LEAD);
    expect(await f.setCmd(second, prepared.reference)).toMatchObject({ exitCode: 0 }); // the refused write kept the grant
  });

  it("does not let one lead's host answer authorize another lead's grant when the slot changes during the read", async () => {
    const f = await setup("lead_or_manager");
    const key = await f.card("Quick fix");
    const a = "thr_lead_a", b = "thr_lead_b";
    await f.setLead(key, b);
    const { reference } = await f.authorize({ key, enabled: true, reason: "small change" }, b);
    await f.setLead(key, a); // A is the current lead when the write starts; B holds the outstanding grant
    let answer!: () => void;
    f.holds.set(a, new Promise<void>((resolve) => { answer = resolve; }));
    f.reads.length = 0;
    const pending = f.setCmd(key, reference);
    while (!f.reads.includes(a)) await new Promise((resolve) => setTimeout(resolve, 5));
    // B becomes current while A's read is pending (the owner's picker brings the former lead back).
    // The notice to the replaced lead reads A's session too, so the picker's call is awaited after A's answer, not before.
    const picker = f.call("updateTaskThreadRole", { taskId: f.taskId(key), threadId: b, role: "lead", expected: { role: "lead", historicalLead: true } });
    while (f.row("SELECT 1 FROM task_threads WHERE task_id=? AND thread_id=? AND role='lead' AND historical_lead=0", f.taskId(key), b).length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    f.holds.delete(a);
    answer(); // A's positive answer arrives now
    expect((await picker).taskThread).toMatchObject({ threadId: b, role: "lead", historicalLead: false });
    const result = await pending;
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr + result.stdout).toMatch(/no longer holds: the host does not confirm/);
    expect(f.stored(key)).toEqual([]);
    expect(f.history(key)).toEqual([]);
    expect(f.row("SELECT 1 FROM session_role_grants")).toHaveLength(1); // the refused write kept the grant
    // A fresh write reads B itself, so the same grant now works for the current lead.
    expect(await f.setCmd(key, reference)).toMatchObject({ exitCode: 0 });
    expect(f.stored(key)).toEqual([{ reason: "small change", by_thread_id: b }]);
    expect(f.row("SELECT 1 FROM session_role_grants")).toEqual([]);
  });

  it("spends a grant once and binds it to the card, change, reason and prior state", async () => {
    const f = await setup("manager");
    const key = await f.card("Quick fix");
    const other = await f.card("Other fix");
    const { reference } = await f.authorize({ key, enabled: true, reason: "small change" });
    expect(await f.setCmd(other, reference)).toMatchObject({ exitCode: 1 }); // another card
    expect(await f.setCmd(key, reference, "a different reason")).toMatchObject({ exitCode: 1 });
    expect(await f.clearCmd(key, reference, "small change")).toMatchObject({ exitCode: 1 }); // another change
    expect(await f.setCmd(key, undefined)).toMatchObject({ exitCode: 1 });
    expect(await f.setCmd(key, reference)).toMatchObject({ exitCode: 0 });
    const replay = await f.setCmd(key, reference);
    expect(replay.stderr + replay.stdout).toMatch(/already has a plan exemption|unknown or was already used/);
    // A grant prepared before a record appeared is stale for the card that has one now.
    const stale = await f.authorize({ key: other, enabled: true, reason: "small change" });
    await f.exempt(other, MANAGER, "set meanwhile");
    expect(await f.setCmd(other, stale.reference)).toMatchObject({ exitCode: 1 });
    expect(f.stored(other)).toEqual([{ reason: "set meanwhile", by_thread_id: MANAGER }]);
    // Only the project's manager at the time of the write.
    const mine = await f.authorize({ key: await f.card("Third fix"), enabled: true, reason: "x" });
    f.db.prepare("UPDATE attention_manager SET manager='thr_new_manager' WHERE tracker_id=?").run(f.projectId);
    expect(await f.setCmd("EXA-3", mine.reference, "x")).toMatchObject({ exitCode: 1 });
    // A grant of the session-role tool is no grant here.
    const roleGrant = await f.harness.callAgentTool(SESSION_ROLE_AUTHORIZE_TOOL, { kind: "attach", key, threadId: OTHER, role: "executor" }, { threadId: "thr_new_manager" } as never);
    expect(await f.setCmd("EXA-3", /wbsr_[\w-]+/.exec(text(roleGrant))?.[0], "x")).toMatchObject({ exitCode: 1 });
  });

  it("guards the reason, the caller and the tool arguments", async () => {
    const f = await setup("manager");
    const key = await f.card("Quick fix");
    for (const reason of ["", "   ", "x".repeat(513), "two\nlines", "line\u2028break", "c1\u0085", "token ghp_" + "a".repeat(36)]) {
      const { result } = await f.authorize({ key, enabled: true, reason });
      expect(refused(result), reason).toBe(true);
      expect(text(result)).not.toContain("ghp_a");
    }
    expect(refused((await f.authorize({ key, enabled: true, reason: "é".repeat(256) })).result)).toBe(false); // 512 bytes exactly
    expect(refused((await f.authorize({ key, enabled: true, reason: "é".repeat(257) })).result)).toBe(true);
    expect(refused(await f.harness.callAgentTool(PLAN_EXEMPTION_AUTHORIZE_TOOL, { key, enabled: true, reason: "ok" }, {} as never))).toBe(true); // no calling thread
    await expect(f.harness.callAgentTool(PLAN_EXEMPTION_AUTHORIZE_TOOL, { key, enabled: true, reason: "ok", threadId: MANAGER } as never, { threadId: MANAGER } as never)).rejects.toThrow(/Unrecognized key/);
    const { reference } = await f.authorize({ key, enabled: true, reason: "ok" });
    const leaked = await f.cli("plan", "exemption", key, "--set", "--reason", "token ghp_" + "a".repeat(36), "--authorization", reference!);
    expect(leaked.exitCode).not.toBe(0);
    expect(leaked.stderr + leaked.stdout).not.toContain("ghp_a");
    expect(f.stored(key)).toEqual([]);
  });

  it("refuses a set on an epic, a card that has a plan, a closed card, and clears with history only", async () => {
    const f = await setup("manager");
    const epic = JSON.parse(await f.ok("create", "--project", "EXA", "--title", "Big", "--type", "epic", "--json")).task.key;
    expect(text((await f.authorize({ key: epic, enabled: true, reason: "x" })).result)).toMatch(/epic/);
    const planned = await f.card("Planned");
    await f.ok("plan", "set", planned, "--base-version", "0", "--summary", "Plan", "--body", PLAN);
    expect(text((await f.authorize({ key: planned, enabled: true, reason: "x" })).result)).toMatch(/has a plan/);
    const key = await f.card("Quick fix");
    expect(text((await f.authorize({ key, enabled: false, reason: "x" })).result)).toMatch(/no plan exemption to clear/);
    await f.exempt(key);
    expect(text((await f.authorize({ key, enabled: true, reason: "again" })).result)).toMatch(/already has a plan exemption/);
    const { reference } = await f.authorize({ key, enabled: false, reason: "plan written elsewhere" });
    await f.clearCmd(key, reference);
    expect(f.stored(key)).toEqual([]); // the clear's reason is not an active record
    expect(f.history(key)[1]).toBe(`Plan exemption cleared on ${key} by @thread:${MANAGER} (manager): plan written elsewhere`);
    expect(JSON.parse(await f.ok("show", key, "--json")).task).not.toHaveProperty("planExemption");
  });

  it("clears the record with the first saved plan, and leaves it after a failed or refused save", async () => {
    const f = await setup("manager");
    const key = await f.card("Quick fix");
    await f.exempt(key);
    const failed = await f.cli("plan", "set", key, "--base-version", "0", "--summary", "Plan", "--body", "token ghp_" + "a".repeat(36));
    expect(failed.exitCode).not.toBe(0);
    const stale = await f.cli("plan", "set", key, "--base-version", "5", "--summary", "Plan", "--body", PLAN);
    expect(stale.exitCode).not.toBe(0);
    expect(f.stored(key)).toHaveLength(1);
    await f.ok("plan", "set", key, "--base-version", "0", "--summary", "Plan", "--body", PLAN);
    expect(f.stored(key)).toEqual([]);
    expect(f.history(key)[1]).toMatch(/^Plan exemption cleared: the first plan \(v1\) was saved \(recorded by @thread:thr_manager: small change\)$/);
    // The card now follows the plan gate: the draft plan does not admit it.
    expect(await f.fails("update", key, "--status", "in_progress")).toMatch(/plan v1 is draft/);
    expect(await f.fails("plan", "exemption", key, "--reason", "x")).toMatch(/apply to --set or --clear/);
    expect(await f.fails("update", key, "--status", "in_review")).toMatch(/enters In Review only after its plan is approved/);
    expect(f.status(key)).toBe("planning");
    // An epic or archived record never acts; the shared predicate agrees with the gate.
    const task = f.row("SELECT * FROM tasks WHERE id=?", f.taskId(key))[0];
    expect(planExemptionActive(f.db, { id: task.id, type: "task", status: "todo", archivedAt: null }, { planExemptionPolicy: "manager" })).toBe(false);
  });

  it("does not take the source exemption across trackers, and clears it on a successful move", async () => {
    const f = await setup("manager");
    await f.ok("project", "create", "--name", "Other", "--prefix", "OTH");
    const otherId = f.projectOf("OTH");
    await f.call("updateProject", { projectId: otherId, planning: "required", planExemptionPolicy: "manager",
      statuses: [{ id: "backlog", name: "Backlog" }, { id: "todo", name: "Todo", requiresApprovedPlan: true }, { id: "in_progress", name: "In Progress", requiresApprovedPlan: true }, { id: "in_review", name: "In Review", requiresApprovedPlan: true }, { id: "done", name: "Done" }, { id: "canceled", name: "Canceled" }] });
    const key = await f.card("Quick fix");
    const id = f.taskId(key);
    await f.exempt(key);
    const refusedMove = await f.cli("move", key, "--project", "OTH");
    expect(refusedMove.exitCode).not.toBe(0);
    expect(refusedMove.stderr + refusedMove.stdout).toMatch(/only after its plan is approved/);
    expect(f.stored(key)).toHaveLength(1); // a refused move changes nothing
    await f.ok("update", key, "--status", "backlog");
    await f.ok("move", key, "--project", "OTH");
    expect(f.row("SELECT 1 FROM task_plan_exemptions WHERE task_id=?", id)).toEqual([]);
    expect(f.row("SELECT body FROM comments WHERE task_id=? AND body LIKE 'Plan exemption%' ORDER BY rowid", id).at(-1).body).toMatch(/^Plan exemption cleared: EXA-1 moved to OTH \(recorded by @thread:thr_manager: small change\)$/);
  });
});
