import { describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { createStore } from "../api";
import { SESSION_ROLE_AUTHORIZE_TOOL } from "./tool";
import { DEFAULT_SESSION_ROLES } from "./catalog";

const MANAGER = "thr_manager";
const text = (result: unknown) => (typeof result === "string" ? result : (result as { content: { text: string }[] }).content[0]!.text);
const refused = (result: unknown) => typeof result !== "string" && (result as { isError?: boolean }).isError === true;
const GATE = { kind: "plugin", pluginId: "spawn-gate" } as const;

async function setup() {
  const host = createFakePluginHost({ pluginId: "work-board" });
  const { bb, harness } = host;
  // What the fake host says about each session; a session not listed is a live one.
  const hosts = new Map<string, Record<string, unknown> | "missing">();
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    const state = hosts.get(threadId);
    if (state === "missing") throw Object.assign(new Error("gone"), { code: "thread_not_found" });
    return makeThreadResponse({ id: threadId, title: `Session ${threadId}`, ...state });
  });
  harness.sdk.stub("threads.queuedMessages.list", async () => []);
  harness.sdk.stub("threads.send", async () => undefined);
  await plugin(bb);
  const store = createStore(bb);
  const db = bb.storage.database();
  const cli = async (...argv: string[]) => harness.runCli(argv);
  const ok = async (...argv: string[]) => {
    const result = await cli(...argv);
    expect(result, result.stderr + result.stdout).toMatchObject({ exitCode: 0 });
    return result.stdout;
  };
  await ok("project", "create", "--name", "Roles", "--prefix", "EXA");
  await ok("create", "--project", "EXA", "--title", "First card");
  await ok("create", "--project", "EXA", "--title", "Second card");
  const projectId = store.tasks.listProjects().find((project) => project.prefix === "EXA")!.id;
  db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, ?, ?, NULL)").run(projectId, MANAGER, new Date().toISOString());
  const call = (method: string, input: unknown, caller?: { kind: "plugin"; pluginId: string } | { kind: "client" }) =>
    harness.callRpc(method, input, caller ? { experimental_caller: caller } : undefined) as Promise<any>;
  const authorize = async (params: Record<string, unknown>, threadId = MANAGER) => {
    const result = await harness.callAgentTool(SESSION_ROLE_AUTHORIZE_TOOL, params, { threadId } as never);
    return { result, reference: /wbsr_[\w-]+/.exec(text(result))?.[0] };
  };
  const taskId = (key: string) => store.tasks.getTaskByKey(key)!.id;
  const roles = (key: string) => store.tasks.listTaskThreads(taskId(key)).map((link) => ({ thread_id: link.threadId, role: link.role })).sort((a, b) => a.thread_id.localeCompare(b.thread_id));
  const notified = () => harness.sdk.callsTo("threads.send").map(([call]) => ({ threadId: (call as { threadId: string }).threadId, text: (call as { input: { text: string }[] }).input[0]!.text }));
  const leads = (key: string) => store.tasks.listTaskThreads(taskId(key)).filter((link) => link.role === "lead").map((link) => ({ thread_id: link.threadId, historical_lead: link.historicalLead ? 1 : 0 })).sort((a, b) => a.thread_id.localeCompare(b.thread_id));
  const history = (key: string) => store.tasks.listComments(taskId(key)).filter((comment) => comment.body.startsWith("Lead replaced")).map((comment) => comment.body);
  return { host, bb, store, harness, db, cli, ok, call, authorize, roles, projectId, taskId, hosts, notified, leads, history };
}

/** The owner's card picker: it sends the role and former-lead state the card showed, read here from the stored link. */
const owner = (f: Awaited<ReturnType<typeof setup>>, taskId: string, threadId: string, role: string | null) => {
  const link = f.store.tasks.listTaskThreads(taskId).find((entry) => entry.threadId === threadId);
  return f.call("updateTaskThreadRole", { taskId, threadId, role, expected: { role: link?.role ?? null, historicalLead: Boolean(link?.historicalLead) } });
};

describe("session roles", () => {
  it("shows role guidance on human reads, leaves JSON alone, and refreshes it after a project note changes", async () => {
    const f = await setup();
    try {
      const threadId = "thr_example";
      const show = (key = "EXA-1", ...options: string[]) =>
        f.harness.runCli(["show", key, "--brief", ...options], { threadId });
      const first = "Check your roles after a start.";
      await f.call("updateProject", { projectId: f.projectId, sessionRoleInstructions: first });
      await f.ok("attach", "EXA-1", "--thread", threadId);
      const machine = (await show("EXA-1", "--json")).stdout;
      expect(machine).not.toContain("Your role on");
      expect(machine).not.toContain(first);
      vi.stubEnv("BB_THREAD_ID", "thr_other");
      expect((await show()).stdout).toContain(first);
      expect((await show()).stdout).toContain("Your role on EXA-1: No role assigned");
      expect((await show()).stdout).not.toContain(first);
      expect((await show("EXA-1", "--role-guidance")).stdout).toContain(first);
      expect((await show("EXA-2")).stdout).toContain("Your role on EXA-2: Not attached");
      expect(await f.ok("threads", "EXA-1")).toContain("1 live session needs a role");
      expect(f.roles("EXA-1")).toEqual([{ thread_id: threadId, role: null }]);
      const second = "Check your roles before closing.";
      await f.call("updateProject", { projectId: f.projectId, sessionRoleInstructions: second });
      expect((await show()).stdout).toContain(second);
      expect(await f.ok("config", "get", "sessionRoleInstructions", "--project", "EXA")).toContain(second);
      expect((await f.call("config.get", { projectId: f.projectId })).values).not.toHaveProperty("sessionRoleInstructions");
      expect((await f.cli("config", "set", "sessionRoleInstructions", first, "--project", "EXA")).exitCode).not.toBe(0);
      await expect(f.call("updateProject", { projectId: f.projectId, sessionRoleInstructions: "я".repeat(501) })).rejects.toThrow();
      expect((await show("EXA-1", "--role-guidance")).stdout).toContain(second);
      await expect(f.call("updateProject", { projectId: f.projectId, sessionRoleInstructions: "-----BEGIN PRIVATE KEY-----" })).rejects.toThrow();
      expect((await show("EXA-1", "--role-guidance")).stdout).toContain(second);
      await f.call("updateProject", { projectId: f.projectId, sessionRoleInstructions: "   " });
      expect((await f.call("config.get", { projectId: f.projectId, key: "sessionRoleInstructions" })).values).toEqual({ sessionRoleInstructions: null });
    } finally { vi.unstubAllEnvs(); await f.harness.dispose(); }
  });

  it("publishes typed grant fields and refuses arguments from another operation", async () => {
    const f = await setup();
    try {
      const tool = f.harness.inspection.registrations.agentTools.find(({ name }) => name === SESSION_ROLE_AUTHORIZE_TOOL);
      if (!tool) throw new Error("The authorization tool was not registered");
      expect(tool.inputSchema).toMatchObject({
        type: "object",
        required: ["kind"],
        properties: {
          kind: { enum: ["catalog", "attach", "correct"] },
          expectedRevision: { type: "integer", minimum: 0 },
          roles: {
            type: "array",
            items: { type: "object", properties: { key: { type: "string" }, label: { type: "string" } } },
          },
        },
      });

      const catalogRequest = { kind: "catalog", project: "EXA", roles: DEFAULT_SESSION_ROLES, expectedRevision: 0 };
      expect(tool.parse(catalogRequest)).toMatchObject({ ok: true });
      expect(tool.parse({ ...catalogRequest, roles: JSON.stringify(catalogRequest.roles) })).toMatchObject({ ok: false });
      expect(tool.parse({ ...catalogRequest, expectedRevision: "0" })).toMatchObject({ ok: false });

      for (const payload of [
        { kind: "catalog", project: "EXA", roles: DEFAULT_SESSION_ROLES },
        { kind: "catalog", project: "EXA", roles: DEFAULT_SESSION_ROLES, expectedRevision: 0, key: "EXA-1" },
        { kind: "attach", key: "EXA-1", threadId: "thr_child", role: null },
        { kind: "correct", key: "EXA-1", threadId: "thr_child" },
      ]) {
        expect((await f.authorize(payload)).result).toSatisfy(refused);
      }
    } finally {
      await f.harness.dispose();
    }
  });

  it("seeds the default catalog and keeps a legacy attachment roleless", async () => {
    const f = await setup();
    const catalog = JSON.parse(await f.ok("config", "get", "sessionRoles", "--project", "EXA", "--json"));
    expect(catalog.values.sessionRoles).toEqual(DEFAULT_SESSION_ROLES);
    expect((await f.call("getSessionRoles", { projectId: f.projectId })).revision).toBe(0);
    await f.ok("attach", "EXA-1", "--thread", "thr_legacy");
    const shown = JSON.parse(await f.ok("show", "EXA-1", "--json"));
    expect(shown.taskThreads).toEqual([expect.objectContaining({ threadId: "thr_legacy", role: null })]);
    await f.harness.dispose();
  });

  it("gives a lead detached by hand neither role nor rights when it is attached again, while delivery keeps the role", async () => {
    const f = await setup();
    const id = f.taskId("EXA-1");
    const assign = (role: string) => f.harness.callAgentTool("work_board_set_card_session_role", { key: "EXA-1", threadId: "thr_target", role }, { threadId: "thr_lead" } as never);
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_lead", role: "lead" }, GATE);
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_target" });
    expect(text(await assign("scout"))).toBe("thr_target now has role scout on EXA-1");

    await f.call("taskThreadsDetach", { taskId: id, threadId: "thr_lead" });
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_lead" });
    const denied = await assign("executor");
    expect(refused(denied)).toBe(true);
    expect(text(denied)).toContain("Only the current lead can assign a role to another attachment");
    expect(f.roles("EXA-1")).toEqual([{ thread_id: "thr_lead", role: null }, { thread_id: "thr_target", role: "scout" }]);
    expect(f.db.prepare("SELECT * FROM task_role_restorations").all()).toEqual([]);
    const { cards } = await f.call("deliveryHistory", { projectId: f.projectId, from: "2000-01-01T00:00:00Z", to: "2100-01-01T00:00:00Z" });
    expect(cards.find((card: { key: string }) => card.key === "EXA-1").sessions).toContainEqual(expect.objectContaining({ threadId: "thr_lead", role: "lead" }));
  });

  it("lets several sessions hold the same non-lead role on one card, with one current lead", async () => {
    const f = await setup();
    const taskId = f.taskId("EXA-1");
    for (const [threadId, role] of [["thr_one", "scout"], ["thr_two", "scout"], ["thr_three", "executor"], ["thr_four", "executor"]] as const)
      await f.call("taskThreadsAttach", { taskId, threadId, role }, GATE);
    expect(f.roles("EXA-1").filter((entry) => entry.role === "scout")).toHaveLength(2);
    expect(f.roles("EXA-1").filter((entry) => entry.role === "executor")).toHaveLength(2);
    await f.call("taskThreadsAttach", { taskId, threadId: "thr_lead_a", role: "lead" }, GATE);
    await f.call("taskThreadsAttach", { taskId, threadId: "thr_lead_b", role: "lead" }, GATE);
    // Only the lead is exclusive: the second lead replaced the first, which stays on the card as a former lead.
    expect(f.roles("EXA-1").filter((entry) => entry.role === "lead")).toHaveLength(2);
    await f.harness.dispose();
  });

  it("lets only the spawn-gate plugin set a role on a new or unassigned attachment, and refuses everyone else", async () => {
    const f = await setup();
    const input = { taskId: f.taskId("EXA-1"), threadId: "thr_child", role: "executor" };
    for (const caller of [undefined, { kind: "client" }, { kind: "plugin", pluginId: "other-plugin" }] as const)
      await expect(f.call("taskThreadsAttach", input, caller)).rejects.toThrow(/manager authorization/);
    expect(f.roles("EXA-1")).toEqual([]); // a refused role-bearing attach leaves no attachment
    expect(await f.call("taskThreadsAttach", input, GATE)).toEqual({ threadId: "thr_child" });
    expect(f.roles("EXA-1")).toEqual([{ thread_id: "thr_child", role: "executor" }]);
    // The same role again is a read-only success; a different one needs the correction operation; a roleless attach keeps it.
    expect(await f.call("taskThreadsAttach", input, GATE)).toEqual({ threadId: "thr_child" });
    await expect(f.call("taskThreadsAttach", { ...input, role: "qa" }, GATE)).rejects.toThrow(/already holds the role executor/);
    await f.call("taskThreadsAttach", { taskId: input.taskId, threadId: "thr_child" });
    expect(f.roles("EXA-1")).toEqual([{ thread_id: "thr_child", role: "executor" }]);
    // An unassigned legacy attachment can be filled; an unknown or retired key never.
    await f.call("taskThreadsAttach", { taskId: input.taskId, threadId: "thr_old" });
    await expect(f.call("taskThreadsAttach", { ...input, threadId: "thr_old", role: "wizard" }, GATE)).rejects.toThrow(/not one of the project's session roles/);
    await f.call("taskThreadsAttach", { ...input, threadId: "thr_old", role: "scout" }, GATE);
    expect(f.roles("EXA-1")).toContainEqual({ thread_id: "thr_old", role: "scout" });
    // The CLI carries no authority by itself, with or without a role argument.
    const cli = await f.cli("attach", "EXA-2", "--thread", "thr_x", "--role", "qa");
    expect(cli.exitCode).not.toBe(0);
    expect(f.roles("EXA-2")).toEqual([]);
    await f.harness.dispose();
  });

  it("never assigns the system's oracle role, even from a stored catalog that lists it", async () => {
    const f = await setup();
    const roles = [...DEFAULT_SESSION_ROLES, { key: "oracle", label: "Oracle" }];
    f.db.prepare("INSERT INTO session_roles(project_id, roles, revision, updated_at) VALUES (?, ?, 1, '2026-01-01')").run(f.projectId, JSON.stringify(roles));
    const taskId = f.taskId("EXA-1");
    await expect(f.call("taskThreadsAttach", { taskId, threadId: "thr_a", role: "oracle" }, GATE)).rejects.toThrow(/not one of the project's session roles/);
    await f.call("taskThreadsAttach", { taskId, threadId: "thr_a" });
    await expect(owner(f, taskId, "thr_a", "oracle")).rejects.toThrow(/not one of the project's session roles/);
    expect(f.roles("EXA-1")).toEqual([{ thread_id: "thr_a", role: null }]);
    expect(JSON.parse(await f.ok("config", "get", "sessionRoles", "--project", "EXA", "--json")).values.sessionRoles).toEqual(roles);
    await f.harness.dispose();
  });

  it("cannot add the oracle key to a catalog, and keeps one that already lists it editable", async () => {
    const f = await setup();
    const roles = [...DEFAULT_SESSION_ROLES, { key: "oracle", label: "Oracle" }];
    const save = (next: unknown, expectedRevision: number) => f.call("updateSessionRoles", { projectId: f.projectId, roles: next, expectedRevision }, { kind: "client" });
    await expect(save(roles, 0)).rejects.toThrow(/reserved/);
    f.db.prepare("INSERT INTO session_roles(project_id, roles, revision, updated_at) VALUES (?, ?, 1, '2026-01-01')").run(f.projectId, JSON.stringify(roles));
    await save([...roles].reverse(), 1);
    await save(DEFAULT_SESSION_ROLES, 2);
    await expect(save(roles, 3)).rejects.toThrow(/reserved/);
    await f.harness.dispose();
  });

  it("hands the lead slot to the newest lead, keeping the old one as a former lead", async () => {
    const f = await setup();
    const id = f.taskId("EXA-1");
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_lead1", role: "lead" }, GATE);
    await f.call("taskThreadsAttach", { taskId: f.taskId("EXA-2"), threadId: "thr_lead1", role: "lead" }, GATE); // the same session leads another card
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_lead2", role: "lead" }, GATE);
    expect(f.leads("EXA-1")).toEqual([{ thread_id: "thr_lead1", historical_lead: 1 }, { thread_id: "thr_lead2", historical_lead: 0 }]);
    expect(f.leads("EXA-2")).toEqual([{ thread_id: "thr_lead1", historical_lead: 0 }]);
    expect(f.history("EXA-1")).toEqual(["Lead replaced on EXA-1: @thread:thr_lead1 is now a former lead, @thread:thr_lead2 is the active lead (by spawn-gate, Spawn Gate RPC)"]);
    // The stable contract: role lead on both, the marker tells them apart; the filter returns both, the human output names them.
    const both = JSON.parse(await f.ok("threads", "EXA-1", "--role", "lead", "--json")).taskThreads;
    expect(both.map((link: { threadId: string; historicalLead: boolean }) => [link.threadId, link.historicalLead]).sort()).toEqual([["thr_lead1", true], ["thr_lead2", false]]);
    const human = await f.ok("threads", "EXA-1");
    expect(human).toContain("Active lead");
    expect(human).toContain("Former lead");
    expect(human).not.toMatch(/(^|\s{2})lead(\s|$)/m); // no second, plain Lead badge
    // A retry, or a roleless attach, neither brings the former lead back nor logs another replacement.
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_lead1", role: "lead" }, GATE);
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_lead1" });
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_lead2", role: "lead" }, GATE);
    expect(f.leads("EXA-1")).toEqual([{ thread_id: "thr_lead1", historical_lead: 1 }, { thread_id: "thr_lead2", historical_lead: 0 }]);
    expect(f.history("EXA-1")).toHaveLength(1);
    // Detaching the current lead vacates the slot; a former lead stays a former lead.
    await f.call("taskThreadsDetach", { taskId: id, threadId: "thr_lead2" });
    expect(f.leads("EXA-1")).toEqual([{ thread_id: "thr_lead1", historical_lead: 1 }]);
    // The database keeps one current lead whatever path wrote it, and a marker only on a lead.
    f.db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role) VALUES ('x1',?,'thr_a','p','t','idle','2026-01-01','2026-01-01','lead')").run(id);
    expect(() => f.db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role) VALUES ('x2',?,'thr_b','p','t','idle','2026-01-01','2026-01-01','lead')").run(id)).toThrow(/UNIQUE/);
    expect(() => f.db.prepare("UPDATE task_threads SET historical_lead=1 WHERE id='x1'").run()).not.toThrow();
    expect(() => f.db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,historical_lead) VALUES ('x3',?,'thr_c','p','t','idle','2026-01-01','2026-01-01',1)").run(id)).toThrow(/CHECK/);
    await f.harness.dispose();
  });

  it("replaces a lead from every authorized path whatever the incumbent's session is doing", async () => {
    const f = await setup();
    const id = f.taskId("EXA-1");
    const states: Array<[string, Record<string, unknown> | "missing"]> = [["live", {}], ["archived", { archivedAt: 1 }], ["failed", { status: "error" }], ["stopping", { status: "stopping" }], ["unreadable", "missing"]];
    for (const [name, host] of states) {
      for (const path of ["spawn-gate", "owner", "manager-rpc", "manager-cli"] as const) {
        const old = `thr_old_${name}_${path}`.slice(0, 40);
        const next = `thr_new_${name}_${path}`.slice(0, 40);
        await f.call("taskThreadsAttach", { taskId: id, threadId: old, role: "lead" }, GATE);
        await f.call("taskThreadsAttach", { taskId: id, threadId: next });
        f.hosts.set(old, host);
        const before = f.notified().length;
        if (path === "spawn-gate") await f.call("taskThreadsDetach", { taskId: id, threadId: next }).then(() => f.call("taskThreadsAttach", { taskId: id, threadId: next, role: "lead" }, GATE));
        else if (path === "owner") await owner(f, id, next, "lead");
        else {
          const grant = await f.authorize({ kind: "correct", key: "EXA-1", threadId: next, role: "lead" });
          if (path === "manager-rpc") await f.call("setTaskThreadRole", { taskId: id, threadId: next, role: "lead", authorization: grant.reference });
          else await f.ok("threads", "set-role", "EXA-1", "--thread", next, "--role", "lead", "--authorization", grant.reference!);
        }
        expect(f.leads("EXA-1").filter((link) => link.historical_lead === 0)).toEqual([{ thread_id: next, historical_lead: 0 }]);
        expect(f.leads("EXA-1").find((link) => link.thread_id === old)).toEqual({ thread_id: old, historical_lead: 1 });
        const told = f.notified().slice(before);
        if (name === "live") expect(told).toEqual([{ threadId: old, text: expect.stringContaining(`EXA-1: @thread:${next} is now the lead`) }]);
        else expect(told, `${name}/${path}`).toEqual([]);
        f.db.prepare("UPDATE task_threads SET role=NULL, historical_lead=0 WHERE task_id=?").run(id);
      }
    }
    const last = f.history("EXA-1").at(-1)!;
    expect(last).toMatch(/by thr_manager, manager CLI|by spawn-gate, Spawn Gate RPC|by owner, owner app|by thr_manager, manager RPC/);
    expect(new Set(f.history("EXA-1").map((line) => /\(by (.*)\)$/.exec(line)![1]))).toEqual(new Set(["spawn-gate, Spawn Gate RPC", "owner, owner app", "thr_manager, manager RPC", "thr_manager, manager CLI"]));
    await f.harness.dispose();
  });

  it("skips the notice when the former lead was made current again, and never undoes the transfer when delivery fails", async () => {
    const f = await setup();
    const id = f.taskId("EXA-1");
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_a", role: "lead" }, GATE);
    // Between the write and the send the former lead is made current again: the stale notice is dropped.
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      f.db.prepare("UPDATE task_threads SET historical_lead=0 WHERE thread_id='thr_a'").run();
      f.db.prepare("UPDATE task_threads SET role=NULL WHERE thread_id='thr_b'").run();
      return makeThreadResponse({ id: threadId });
    });
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_b", role: "lead" }, GATE);
    expect(f.notified()).toEqual([]);
    // A failed delivery is logged on the card, the transfer stands, and a retry does not send again.
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }));
    f.db.prepare("UPDATE task_threads SET role=NULL, historical_lead=0 WHERE thread_id='thr_b'").run();
    f.db.prepare("UPDATE task_threads SET role='lead', historical_lead=0 WHERE thread_id='thr_a'").run();
    f.harness.sdk.stub("threads.send", async () => { throw new Error("host down"); });
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_c", role: "lead" }, GATE).catch(() => undefined);
    f.harness.sdk.stub("threads.send", async () => undefined);
    expect(f.leads("EXA-1").filter((link) => link.historical_lead === 0).map((link) => link.thread_id)).toEqual(["thr_c"]);
    const comments = f.store.tasks.listComments(id).filter((comment) => comment.body.startsWith("The former lead"));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("could not be told");
    const sends = f.notified().length;
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_c", role: "lead" }, GATE);
    expect(f.notified()).toHaveLength(sends);
    await f.harness.dispose();
  });

  it("lets a correction bring an available former lead back, and refuses one whose session is gone; unarchiving never reclaims", async () => {
    const f = await setup();
    const id = f.taskId("EXA-1");
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_a", role: "lead" }, GATE);
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_b", role: "lead" }, GATE);
    // thr_a was archived when it was replaced and is unarchived later: nothing gives the slot back by itself.
    f.hosts.set("thr_a", { archivedAt: 1 });
    f.hosts.delete("thr_a");
    await f.call("listTaskThreads", { taskId: id });
    expect(f.leads("EXA-1")).toEqual([{ thread_id: "thr_a", historical_lead: 1 }, { thread_id: "thr_b", historical_lead: 0 }]);
    // Its session is gone at the final check: refused, nothing changes.
    f.hosts.set("thr_a", "missing");
    await expect(owner(f, id, "thr_a", "lead")).rejects.toThrow(/no longer available/);
    f.hosts.set("thr_a", { archivedAt: 1 });
    await expect(owner(f, id, "thr_a", "lead")).rejects.toThrow(/no longer available/);
    expect(f.leads("EXA-1")).toEqual([{ thread_id: "thr_a", historical_lead: 1 }, { thread_id: "thr_b", historical_lead: 0 }]);
    f.hosts.delete("thr_a");
    expect((await owner(f, id, "thr_a", "lead")).taskThread).toMatchObject({ role: "lead", historicalLead: false });
    expect(f.leads("EXA-1")).toEqual([{ thread_id: "thr_a", historical_lead: 0 }, { thread_id: "thr_b", historical_lead: 1 }]);
    // Clearing or changing a former lead's role drops the marker with the role.
    await owner(f, id, "thr_b", "planner");
    expect(f.roles("EXA-1")).toEqual([{ thread_id: "thr_a", role: "lead" }, { thread_id: "thr_b", role: "planner" }]);
    expect(f.store.tasks.listTaskThreads(id).find((link) => link.threadId === "thr_b")?.historicalLead).toBe(false);
    await f.harness.dispose();
  });

  it("serializes concurrent replacements and rolls the role and the history back together", async () => {
    const f = await setup();
    const id = f.taskId("EXA-1");
    await Promise.all(["thr_a", "thr_b", "thr_c", "thr_d"].map((threadId) => f.call("taskThreadsAttach", { taskId: id, threadId, role: "lead" }, GATE)));
    const rows = f.leads("EXA-1");
    expect(rows).toHaveLength(4);
    expect(rows.filter((link) => link.historical_lead === 0)).toHaveLength(1);
    expect(f.history("EXA-1")).toHaveLength(3);
    // The history event cannot be written: the new attachment, its role and the demotion are all undone.
    const current = rows.find((link) => link.historical_lead === 0)!.thread_id;
    f.db.exec("CREATE TRIGGER no_history BEFORE INSERT ON comments WHEN NEW.body LIKE 'Lead replaced%' BEGIN SELECT RAISE(ABORT, 'history unavailable'); END;");
    await expect(f.call("taskThreadsAttach", { taskId: id, threadId: "thr_e", role: "lead" }, GATE)).rejects.toThrow(/history unavailable/);
    expect(f.roles("EXA-1").map((link) => link.thread_id)).not.toContain("thr_e");
    expect(f.leads("EXA-1").filter((link) => link.historical_lead === 0)).toEqual([{ thread_id: current, historical_lead: 0 }]);
    await f.harness.dispose();
  });

  it("finds a card's sessions by exact role in the CLI and the RPC", async () => {
    const f = await setup();
    const id = f.taskId("EXA-1");
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_a", role: "lead" }, GATE);
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_b", role: "executor" }, GATE);
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_c" });
    const lead = JSON.parse(await f.ok("threads", "EXA-1", "--role", "lead", "--json"));
    expect(lead.taskThreads.map((link: { threadId: string }) => link.threadId)).toEqual(["thr_a"]);
    expect((await f.call("listTaskThreads", { taskId: id, role: "executor", reconcile: false })).taskThreads.map((link: { threadId: string }) => link.threadId)).toEqual(["thr_b"]);
    expect((await f.call("listTaskThreads", { taskId: id, role: "qa" })).taskThreads).toEqual([]);
    expect((await f.call("listTaskThreads", { taskId: id })).taskThreads).toHaveLength(3);
    expect(await f.ok("threads", "EXA-1")).toContain("executor");
    await f.harness.dispose();
  });

  it("lets the manager replace the catalog with one authorization for exactly that change, once", async () => {
    const f = await setup();
    const next = [{ key: "lead", label: "Lead" }, { key: "executor", label: "Implementer" }, { key: "auditor", label: "Auditor" }];
    const revision = JSON.parse(await f.ok("config", "get", "sessionRolesRevision", "--project", "EXA", "--json")).values.sessionRolesRevision;
    expect(revision).toBe(0);
    const value = JSON.stringify(next);
    // No grant, a stranger's, a missing manager context, a stale revision: nothing is authorized or written.
    expect((await f.cli("config", "set", "sessionRoles", value, "--project", "EXA", "--expected-revision", "0")).exitCode).not.toBe(0);
    expect(refused((await f.authorize({ kind: "catalog", project: "EXA", roles: next, expectedRevision: 0 }, "thr_stranger")).result)).toBe(true);
    expect(refused((await f.authorize({ kind: "catalog", project: "EXA", roles: next, expectedRevision: 0 }, "")).result)).toBe(true);
    expect(refused((await f.authorize({ kind: "catalog", project: "EXA", roles: next, expectedRevision: 3 })).result)).toBe(true);
    const { reference } = await f.authorize({ kind: "catalog", project: "EXA", roles: next, expectedRevision: 0 });
    expect(reference).toBeTruthy();
    // A different value, or another revision, does not match the grant and does not spend it.
    const other = await f.cli("config", "set", "sessionRoles", JSON.stringify([{ key: "lead", label: "Boss" }]), "--project", "EXA", "--expected-revision", "0", "--authorization", reference!);
    expect(other.exitCode).not.toBe(0);
    expect(other.stderr + other.stdout).toMatch(/different change/);
    expect(JSON.parse(await f.ok("config", "set", "sessionRoles", value, "--project", "EXA", "--expected-revision", "0", "--authorization", reference!, "--json")).value).toEqual(next);
    const replay = await f.cli("config", "set", "sessionRoles", value, "--project", "EXA", "--expected-revision", "1", "--authorization", reference!);
    expect(replay.stderr + replay.stdout).toMatch(/unknown or was already used/);
    expect((await f.call("getSessionRoles", { projectId: f.projectId })).revision).toBe(1);
    // Only a digest is stored.
    expect(JSON.stringify(f.db.prepare("SELECT * FROM session_role_grants").all())).not.toContain(reference!);
    await f.harness.dispose();
  });

  it("refuses expired grants and a manager change, and reads no grant after a handover", async () => {
    const f = await setup();
    const id = f.taskId("EXA-1");
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_a" });
    const { reference } = await f.authorize({ kind: "correct", key: "EXA-1", threadId: "thr_a", role: "planner" });
    f.db.prepare("UPDATE session_role_grants SET expires_at='2000-01-01T00:00:00.000Z'").run();
    await expect(f.call("setTaskThreadRole", { taskId: id, threadId: "thr_a", role: "planner", authorization: reference })).rejects.toThrow(/expired/);
    const fresh = await f.authorize({ kind: "correct", key: "EXA-1", threadId: "thr_a", role: "planner" });
    f.db.prepare("UPDATE attention_manager SET manager='thr_new_manager'").run();
    await expect(f.call("setTaskThreadRole", { taskId: id, threadId: "thr_a", role: "planner", authorization: fresh.reference })).rejects.toThrow(/no longer this project's manager/);
    expect((await f.authorize({ kind: "correct", key: "EXA-1", threadId: "thr_a", role: "planner" })).result).toSatisfy(refused); // the old manager cannot authorize
    f.db.prepare("DELETE FROM attention_manager").run();
    expect(text((await f.authorize({ kind: "correct", key: "EXA-1", threadId: "thr_a", role: "planner" }, "thr_new_manager")).result)).toMatch(/no manager session configured/);
    expect(f.roles("EXA-1")).toEqual([{ thread_id: "thr_a", role: null }]);
    await f.harness.dispose();
  });

  it("corrects and clears a role with the manager's authorization, keeping retired roles visible and queryable", async () => {
    const f = await setup();
    const id = f.taskId("EXA-1");
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_a", role: "reader" }, GATE);
    // The role changed since the authorization was prepared: refused.
    const stale = await f.authorize({ kind: "correct", key: "EXA-1", threadId: "thr_a", role: "scout" });
    f.db.prepare("UPDATE task_threads SET role='critic'").run();
    await expect(f.call("setTaskThreadRole", { taskId: id, threadId: "thr_a", role: "scout", authorization: stale.reference })).rejects.toThrow(/different change/);
    f.db.prepare("UPDATE task_threads SET role='reader'").run();
    // Retire the role: the attachment keeps it, marked, and an exact filter still finds it.
    const catalog = DEFAULT_SESSION_ROLES.filter((role) => role.key !== "reader");
    const grant = await f.authorize({ kind: "catalog", project: "EXA", roles: catalog, expectedRevision: 0 });
    await f.ok("config", "set", "sessionRoles", JSON.stringify(catalog), "--project", "EXA", "--expected-revision", "0", "--authorization", grant.reference!);
    expect(f.roles("EXA-1")).toEqual([{ thread_id: "thr_a", role: "reader" }]);
    expect(await f.ok("threads", "EXA-1")).toContain("reader (retired)");
    expect(JSON.parse(await f.ok("threads", "EXA-1", "--role", "reader", "--json")).taskThreads).toHaveLength(1);
    // No new assignment of a retired key, by the gate or a correction.
    await expect(f.call("taskThreadsAttach", { taskId: f.taskId("EXA-2"), threadId: "thr_z", role: "reader" }, GATE)).rejects.toThrow(/not one of/);
    expect(refused((await f.authorize({ kind: "correct", key: "EXA-1", threadId: "thr_a", role: "reader" })).result)).toBe(true);
    // Correct to an active replacement through the CLI, then clear.
    const move = await f.authorize({ kind: "correct", key: "EXA-1", threadId: "thr_a", role: "scout" });
    expect(await f.ok("threads", "set-role", "EXA-1", "--thread", "thr_a", "--role", "scout", "--authorization", move.reference!)).toContain("role scout");
    const clear = await f.authorize({ kind: "correct", key: "EXA-1", threadId: "thr_a", role: null });
    expect(JSON.parse(await f.ok("threads", "set-role", "EXA-1", "--thread", "thr_a", "--clear", "--authorization", clear.reference!, "--json")).taskThread.role).toBeNull();
    // Re-adding a key restores the meaning of the assignments that kept it.
    f.db.prepare("UPDATE task_threads SET role='reader'").run();
    const readd = await f.authorize({ kind: "catalog", project: "EXA", roles: DEFAULT_SESSION_ROLES, expectedRevision: 1 });
    await f.ok("config", "set", "sessionRoles", JSON.stringify(DEFAULT_SESSION_ROLES), "--project", "EXA", "--expected-revision", "1", "--authorization", readd.reference!);
    expect(await f.ok("threads", "EXA-1")).not.toContain("retired");
    await f.harness.dispose();
  });

  it("attaches a first session with a role in one command under an active-card limit", async () => {
    const f = await setup();
    f.harness.sdk.stub("threads.list", async () => []);
    f.harness.sdk.stub("threads.events.list", async () => []);
    expect(await f.call("updateActiveCardLimit", { projectId: f.projectId, limit: 3, expectedRevision: 0 })).toMatchObject({ status: "saved" });
    const grant = await f.authorize({ kind: "attach", key: "EXA-1", threadId: "thr_lead", role: "lead" });
    await f.ok("attach", "EXA-1", "--thread", "thr_lead", "--role", "lead", "--authorization", grant.reference!);
    expect(f.roles("EXA-1")).toEqual([{ thread_id: "thr_lead", role: "lead" }]);
    await f.harness.dispose();
  });

  it("authorizes a manager attach with a role, a lead conflict spends nothing, and an explicit empty catalog stays empty", async () => {
    const f = await setup();
    const id = f.taskId("EXA-1");
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_lead", role: "lead" }, GATE);
    const grant = await f.authorize({ kind: "attach", key: "EXA-1", threadId: "thr_lead2", role: "lead" });
    f.db.exec("CREATE TRIGGER no_history BEFORE INSERT ON comments WHEN NEW.body LIKE 'Lead replaced%' BEGIN SELECT RAISE(ABORT, 'history unavailable'); END;");
    const refusal = await f.cli("attach", "EXA-1", "--thread", "thr_lead2", "--role", "lead", "--authorization", grant.reference!);
    expect(refusal.exitCode).not.toBe(0);
    // A failed write spends nothing: the same grant authorizes the attach below.
    expect(f.roles("EXA-1")).toEqual([{ thread_id: "thr_lead", role: "lead" }]);
    f.db.exec("DROP TRIGGER no_history");
    await f.ok("attach", "EXA-1", "--thread", "thr_lead2", "--role", "lead", "--authorization", grant.reference!);
    expect(f.leads("EXA-1")).toEqual([{ thread_id: "thr_lead", historical_lead: 1 }, { thread_id: "thr_lead2", historical_lead: 0 }]);
    f.db.prepare("UPDATE task_threads SET role=NULL, historical_lead=0 WHERE role='lead'").run();
    f.db.prepare("UPDATE task_threads SET role='lead' WHERE thread_id='thr_lead'").run();
    const planner = await f.authorize({ kind: "attach", key: "EXA-1", threadId: "thr_p", role: "planner" });
    expect(await f.ok("attach", "EXA-1", "--thread", "thr_p", "--role", "planner", "--authorization", planner.reference!)).toContain("as planner");
    expect(f.roles("EXA-1")).toContainEqual({ thread_id: "thr_p", role: "planner" });
    // An authorization is for this card and session only.
    const wrong = await f.authorize({ kind: "attach", key: "EXA-1", threadId: "thr_q", role: "qa" });
    expect((await f.cli("attach", "EXA-2", "--thread", "thr_q", "--role", "qa", "--authorization", wrong.reference!)).exitCode).not.toBe(0);
    const empty = await f.authorize({ kind: "catalog", project: "EXA", roles: [], expectedRevision: 0 });
    await f.ok("config", "set", "sessionRoles", "[]", "--project", "EXA", "--expected-revision", "0", "--authorization", empty.reference!);
    expect(JSON.parse(await f.ok("config", "get", "sessionRoles", "--project", "EXA", "--json")).values.sessionRoles).toEqual([]);
    await expect(f.call("taskThreadsAttach", { taskId: f.taskId("EXA-2"), threadId: "thr_n", role: "executor" }, GATE)).rejects.toThrow(/not one of/);
    await f.harness.dispose();
  });

  it("validates catalogs: slugs, labels, duplicates, bounds and secrets", async () => {
    const f = await setup();
    const bad = [
      [{ key: "Lead", label: "Lead" }], [{ key: "a b", label: "x" }], [{ key: "ok", label: "  " }], [{ key: "ok", label: "x".repeat(65) }],
      [{ key: "ok", label: "a" }, { key: "ok", label: "b" }], Array.from({ length: 33 }, (_, index) => ({ key: `r${index}`, label: "x" })),
      [{ key: "ok", label: "ghp_" + "a".repeat(40) }], [{ key: "ok", label: "x", extra: 1 }],
    ];
    for (const roles of bad) {
      const grant = await f.authorize({ kind: "catalog", project: "EXA", roles, expectedRevision: 0 }).catch(() => ({ reference: undefined }));
      expect(grant.reference).toBeUndefined();
      await expect(f.call("updateSessionRoles", { projectId: f.projectId, roles, expectedRevision: 0 })).rejects.toThrow();
    }
    expect((await f.call("getSessionRoles", { projectId: f.projectId })).revision).toBe(0);
    await f.harness.dispose();
  });

  it("serves the owner's settings and card picker routes with the same validation, revision conflicts and lead rule", async () => {
    const f = await setup();
    const id = f.taskId("EXA-1");
    const roles = [...DEFAULT_SESSION_ROLES, { key: "auditor", label: "Auditor" }];
    expect((await f.call("updateSessionRoles", { projectId: f.projectId, roles, expectedRevision: 0 })).revision).toBe(1);
    await expect(f.call("updateSessionRoles", { projectId: f.projectId, roles: DEFAULT_SESSION_ROLES, expectedRevision: 0 })).rejects.toThrow(/changed since they were read/);
    expect((await f.call("getSessionRoles", { projectId: f.projectId })).roles).toEqual(roles);
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_a" });
    await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_b" });
    expect((await owner(f, id, "thr_a", "lead")).taskThread.role).toBe("lead");
    expect((await owner(f, id, "thr_b", "lead")).taskThread.role).toBe("lead");
    expect(f.leads("EXA-1")).toEqual([{ thread_id: "thr_a", historical_lead: 1 }, { thread_id: "thr_b", historical_lead: 0 }]);
    await owner(f, id, "thr_a", null);
    await expect(owner(f, id, "thr_b", "wizard")).rejects.toThrow(/not one of/);
    expect((await owner(f, id, "thr_b", null)).taskThread.role).toBeNull();
    expect((await owner(f, id, "thr_a", "lead")).taskThread.role).toBe("lead");
    await expect(owner(f, id, "thr_none", null)).rejects.toThrow(/not attached/);
    await f.harness.dispose();
  });

  describe("lead history across automatic cleanup", () => {
    const retired = (f: Awaited<ReturnType<typeof setup>>, key: string) => f.store.tasks.listRetiredLeads(f.taskId(key)).map((entry) => ({ thread_id: entry.threadId, reason: entry.reason })).sort((a, b) => a.thread_id.localeCompare(b.thread_id));
    const detachedLines = (f: Awaited<ReturnType<typeof setup>>, key: string) => f.store.tasks.listComments(f.taskId(key)).filter((comment) => comment.body.startsWith("Thread detached")).map((comment) => comment.body);

    it("keeps a former lead archived after its replacement: default reads, the CLI and the card history retain it", async () => {
      const f = await setup();
      const id = f.taskId("EXA-1");
      await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_old", role: "lead" }, GATE);
      await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_new", role: "lead" }, GATE);
      f.hosts.set("thr_old", { archivedAt: 1 });
      const read = await f.call("listTaskThreads", { taskId: id });
      expect(read.taskThreads.map((link: { threadId: string }) => link.threadId)).toEqual(["thr_new"]);
      expect(read.retiredLeads).toEqual([expect.objectContaining({ threadId: "thr_old", role: "lead", historicalLead: true, reason: "archived" })]);
      expect(f.history("EXA-1")).toHaveLength(1); // the replacement event is still there
      expect(detachedLines(f, "EXA-1")).toEqual([expect.stringMatching(/^Thread detached \(archived\): @thread:thr_old/)]);
      // Later reads (stored, reconciled, role-filtered) and a restart of the lookup add no second line and keep the record.
      for (let i = 0; i < 3; i++) await f.call("listTaskThreads", { taskId: id });
      expect((await f.call("listTaskThreads", { taskId: id, reconcile: false })).retiredLeads).toHaveLength(1);
      expect((await f.call("listTaskThreads", { taskId: id, role: "lead" })).retiredLeads).toHaveLength(1);
      expect((await f.call("listTaskThreads", { taskId: id, role: "executor" })).retiredLeads).toEqual([]);
      expect(detachedLines(f, "EXA-1")).toHaveLength(1);
      const cli = JSON.parse(await f.ok("threads", "EXA-1", "--role", "lead", "--json"));
      expect(cli.retiredLeads).toEqual([expect.objectContaining({ threadId: "thr_old", reason: "archived" })]);
      const human = await f.ok("threads", "EXA-1");
      expect(human).toMatch(/thr_old\s+Former lead\s+retired \(archived\)/);
      expect(human).toMatch(/thr_new\s+Active lead/);
      expect(await f.ok("show", "EXA-1")).toMatch(/thr_old\s+Former lead\s+retired \(archived\)/);
      await f.harness.dispose();
    });

    it("keeps an archived incumbent that a successor replaces, whichever happens first", async () => {
      const f = await setup();
      // Replaced before any reconciliation saw the archive: the incumbent turns into a former lead, then its link is retired.
      const first = f.taskId("EXA-1");
      await f.call("taskThreadsAttach", { taskId: first, threadId: "thr_inc", role: "lead" }, GATE);
      f.hosts.set("thr_inc", { archivedAt: 1 });
      const before = f.notified().length;
      await f.call("taskThreadsAttach", { taskId: first, threadId: "thr_succ", role: "lead" }, GATE);
      expect(f.leads("EXA-1")).toEqual([{ thread_id: "thr_inc", historical_lead: 1 }, { thread_id: "thr_succ", historical_lead: 0 }]);
      expect(f.notified().slice(before)).toEqual([]); // an archived session is no destination
      const read = await f.call("listTaskThreads", { taskId: first });
      expect(read.taskThreads).toEqual([expect.objectContaining({ threadId: "thr_succ", role: "lead", historicalLead: false })]);
      expect(read.retiredLeads).toEqual([expect.objectContaining({ threadId: "thr_inc", reason: "archived", historicalLead: true })]);
      expect(f.history("EXA-1")).toHaveLength(1);
      // Retired before the successor arrives: the slot is free, so there is nothing to replace and no second event.
      const second = f.taskId("EXA-2");
      await f.call("taskThreadsAttach", { taskId: second, threadId: "thr_inc2", role: "lead" }, GATE);
      f.hosts.set("thr_inc2", { archivedAt: 1 });
      expect((await f.call("listTaskThreads", { taskId: second })).retiredLeads).toEqual([expect.objectContaining({ threadId: "thr_inc2", reason: "archived" })]);
      await f.call("taskThreadsAttach", { taskId: second, threadId: "thr_succ2", role: "lead" }, GATE);
      expect(f.leads("EXA-2")).toEqual([{ thread_id: "thr_succ2", historical_lead: 0 }]);
      expect(f.history("EXA-2")).toEqual([]);
      expect(retired(f, "EXA-2")).toEqual([{ thread_id: "thr_inc2", reason: "archived" }]);
      await f.harness.dispose();
    });

    it("never treats a retired lead as a worker or a destination, and does not revive it when its session is unarchived", async () => {
      const f = await setup();
      const id = f.taskId("EXA-1");
      await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_gone", role: "lead" }, GATE);
      f.hosts.set("thr_gone", { archivedAt: 1 });
      await f.call("listTaskThreads", { taskId: id });
      const lines = detachedLines(f, "EXA-1");
      f.hosts.delete("thr_gone"); // unarchived
      const read = await f.call("listTaskThreads", { taskId: id });
      expect(read.taskThreads).toEqual([]);
      expect(read.retiredLeads).toHaveLength(1);
      expect(f.leads("EXA-1")).toEqual([]);
      expect(detachedLines(f, "EXA-1")).toEqual(lines);
      // A new lead takes the free slot: nothing to replace, so the live-again session is not told anything.
      const before = f.notified().length;
      await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_next", role: "lead" }, GATE);
      expect(f.notified().slice(before)).toEqual([]);
      expect(f.history("EXA-1")).toEqual([]);
      // It cannot be detached or corrected as an attachment, and an explicit attach makes it live and drops the record.
      await expect(f.call("taskThreadsDetach", { taskId: id, threadId: "thr_gone" })).rejects.toThrow(/not attached/);
      await expect(owner(f, id, "thr_gone", "lead")).rejects.toThrow(/not attached/);
      await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_gone" });
      expect(retired(f, "EXA-1")).toEqual([]);
      expect((await f.call("listTaskThreads", { taskId: id })).taskThreads.map((link: { threadId: string }) => link.threadId).sort()).toEqual(["thr_gone", "thr_next"]);
      await f.harness.dispose();
    });

    it("retains deleted and missing leads, and still removes roleless, private and manually detached links without a record", async () => {
      const f = await setup();
      const id = f.taskId("EXA-1");
      for (const name of ["deleted", "missing", "roleless", "private", "manual"]) await f.call("taskThreadsAttach", { taskId: id, threadId: `thr_${name}`, ...(name === "roleless" || name === "private" || name === "manual" ? {} : { role: name === "deleted" ? "lead" : "executor" }) }, GATE);
      // A former lead that goes missing, and a current lead that is deleted.
      await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_second", role: "lead" }, GATE);
      f.db.prepare("UPDATE task_threads SET role='lead', historical_lead=1 WHERE thread_id='thr_missing'").run();
      f.hosts.set("thr_deleted", { deletedAt: 1 });
      f.hosts.set("thr_missing", "missing");
      f.hosts.set("thr_roleless", { archivedAt: 1 });
      f.hosts.set("thr_private", { visibility: "hidden", originKind: "fork", originPluginId: "side-chat" });
      f.db.prepare("UPDATE task_threads SET role='lead', historical_lead=1 WHERE thread_id='thr_private'").run(); // even a lead: a side chat never stays on a card
      await f.call("taskThreadsDetach", { taskId: id, threadId: "thr_manual" });
      const read = await f.call("listTaskThreads", { taskId: id });
      expect(retired(f, "EXA-1")).toEqual([{ thread_id: "thr_deleted", reason: "deleted" }, { thread_id: "thr_missing", reason: "missing" }]);
      expect(read.retiredLeads.map((lead: { threadId: string }) => lead.threadId).sort()).toEqual(["thr_deleted", "thr_missing"]);
      expect(read.taskThreads.map((link: { threadId: string }) => link.threadId)).toEqual(["thr_second"]);
      const lines = detachedLines(f, "EXA-1");
      expect(lines.find((line) => line.includes("thr_roleless"))).toContain("(archived)");
      expect(lines.find((line) => line.includes("thr_manual"))).toContain("(manual)");
      expect(lines.find((line) => line.includes("thr_private"))).toContain("(private)");
      expect(f.store.tasks.listRetiredLeads(id).filter((entry) => ["thr_roleless", "thr_manual", "thr_private"].includes(entry.threadId))).toHaveLength(0);
      await f.harness.dispose();
    });

    it("keeps a lead released from a closed card, and its record goes with the card", async () => {
      const f = await setup();
      const id = f.taskId("EXA-1");
      await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_worker", role: "lead" }, GATE);
      await f.ok("update", "EXA-1", "--status", "done");
      f.db.prepare("UPDATE task_threads SET live_status='working' WHERE thread_id='thr_worker'").run();
      await f.harness.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "thr_worker", status: "idle" }), lastAssistantText: null });
      expect(f.leads("EXA-1")).toEqual([]);
      expect(retired(f, "EXA-1")).toEqual([{ thread_id: "thr_worker", reason: "released" }]);
      expect(detachedLines(f, "EXA-1")).toEqual([expect.stringMatching(/finished its turn after EXA-1 was closed$/)]);
      f.db.prepare("DELETE FROM tasks WHERE id=?").run(id);
      expect(f.store.tasks.listRetiredLeads(id)).toEqual([]); // cascade
      await f.harness.dispose();
    });

    it("refuses an owner role correction over a role or former-lead state that changed since the card was loaded", async () => {
      const f = await setup();
      const id = f.taskId("EXA-1");
      await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_a", role: "lead" }, GATE);
      const stale = { taskId: id, threadId: "thr_a", role: "planner" };
      // The card showed the current lead; meanwhile a successor replaced it.
      await f.call("taskThreadsAttach", { taskId: id, threadId: "thr_b", role: "lead" }, GATE);
      await expect(f.call("updateTaskThreadRole", { ...stale, expected: { role: "lead", historicalLead: false } })).rejects.toThrow(/changed since the card was loaded \(now Former lead\)/);
      // Reactivation from a stale picture is refused too, and nothing was written.
      await expect(f.call("updateTaskThreadRole", { taskId: id, threadId: "thr_a", role: "lead", expected: { role: "planner", historicalLead: false } })).rejects.toThrow(/changed since the card was loaded/);
      expect(f.leads("EXA-1")).toEqual([{ thread_id: "thr_a", historical_lead: 1 }, { thread_id: "thr_b", historical_lead: 0 }]);
      expect(f.history("EXA-1")).toHaveLength(1);
      // The current picture is accepted; the input without the expected state is invalid.
      expect((await f.call("updateTaskThreadRole", { ...stale, expected: { role: "lead", historicalLead: true } })).taskThread).toMatchObject({ role: "planner", historicalLead: false });
      await expect(f.call("updateTaskThreadRole", stale)).rejects.toThrow(/input validation/);
      await f.harness.dispose();
    });
  });
});

describe("native self and lead role writes", () => {
  const tool = "work_board_set_card_session_role";
  it("guides the lead and self-attach paths without granting CLI role authority", async () => {
    const f = await setup();
    try {
      const key = "EXA-1", lead = "thr_example", target = "thr_other";
      const callTool = (caller: string, role: string, threadId?: string) =>
        f.harness.callAgentTool(tool, { key, role, ...(threadId ? { threadId } : {}) }, { threadId: caller } as never);
      const attach = (caller: string, ...args: string[]) =>
        f.harness.runCli(["attach", key, ...args], { threadId: caller });
      const refusedLead = await attach(lead, "--role", "lead");
      expect(refusedLead.exitCode).not.toBe(0);
      expect(refusedLead.stderr).toContain("This card has no current lead");
      expect(refusedLead.stderr).toContain("work_board_authorize_session_role_change");
      expect(f.roles(key)).toEqual([]);
      expect((await attach(lead)).exitCode).toBe(0);
      expect(await callTool(lead, "lead")).not.toSatisfy(refused);

      const direct = await attach(lead, "--thread", target, "--role", "qa");
      expect(direct.exitCode).not.toBe(0);
      expect(direct.stderr).toContain("Nothing was attached");
      expect(direct.stderr).toContain(`\`bb work-board attach ${key} --thread ${target}\``);
      expect(direct.stderr).toContain("If work_board_set_card_session_role is available");
      expect(direct.stderr).toContain("without threadId to fill your own empty role");
      expect(direct.stderr).toContain("role picker");
      expect(direct.stderr).not.toContain("work_board_authorize_session_role_change");
      expect(f.roles(key)).toEqual([{ thread_id: lead, role: "lead" }]);
      expect((await attach(lead, "--thread", target)).exitCode).toBe(0);
      expect(await callTool(lead, "qa", target)).not.toSatisfy(refused);
      expect((await attach("thr_self")).exitCode).toBe(0);
      expect(await callTool("thr_self", "reader")).not.toSatisfy(refused);
      expect(f.roles(key)).toEqual([
        { thread_id: lead, role: "lead" }, { thread_id: target, role: "qa" }, { thread_id: "thr_self", role: "reader" },
      ]);

      const differentRole = await attach(lead, "--thread", target, "--role", "reader");
      expect(differentRole.stderr).toContain("already holds the role qa");
      expect(differentRole.stderr).toContain("current lead assigns the role");
      expect(differentRole.stderr).not.toContain("fill your own empty role");
      expect(f.roles(key).find(row => row.thread_id === target)?.role).toBe("qa");

      // A saved former lead is not the current lead, even when its thread is available.
      f.db.prepare("UPDATE task_threads SET historical_lead=1 WHERE task_id=? AND thread_id=?").run(f.taskId(key), lead);
      expect((await attach(lead, "--thread", "thr_new", "--role", "qa")).stderr).toContain("This card has no current lead");
      expect(f.roles(key)).toHaveLength(3);
    } finally { await f.harness.dispose(); }
  });

  it("uses the host caller, fills an empty attachment and makes retries read-only", async () => {
    const f = await setup();
    try {
      const key = "EXA-1";
      const caller = "thr_example";
      const invoke = (role: string | null, threadId?: string) =>
        f.harness.callAgentTool(tool, { key, role, ...(threadId ? { threadId } : {}) }, { threadId: caller } as never);
      await f.ok("attach", key, "--thread", caller);
      await f.ok("attach", key, "--thread", "thr_other");
      expect(await f.harness.callAgentTool(tool, { key, role: "qa" })).toSatisfy(refused);
      expect(await invoke("qa", "thr_other")).toSatisfy(refused);
      expect(text(await invoke("qa", caller))).toContain("Omit threadId");
      expect(text(await invoke("qa"))).toContain("now has role qa");
      expect(text(await invoke("qa"))).toContain("already has role qa");
      expect(await invoke("reader")).toSatisfy(refused);
      expect(await invoke(null)).toSatisfy(refused);
      expect(f.roles(key)).toEqual([{ thread_id: caller, role: "qa" }, { thread_id: "thr_other", role: null }]);
      const rows = f.store.tasks.listComments(f.taskId(key)).filter((comment) => comment.body.startsWith("Session role on"));
      expect(rows).toMatchObject([{ body: expect.stringContaining("changed from none to qa (by thr_example, self role tool)") }]);
      expect(f.notified()).toEqual([]);
    } finally {
      await f.harness.dispose();
    }
  });

  it("preserves the occupied slot and lets the current lead correct, transfer and clear it", async () => {
    const f = await setup();
    try {
      const key = "EXA-1";
      const lead = "thr_example";
      const successor = "thr_successor";
      const reader = "thr_reader";
      for (const id of [lead, successor, reader]) await f.ok("attach", key, "--thread", id);
      const invoke = (caller: string, role: string | null, target?: string) =>
        f.harness.callAgentTool(tool, { key, role, ...(target ? { threadId: target } : {}) }, { threadId: caller } as never);
      expect(await invoke(lead, "lead")).not.toSatisfy(refused);
      f.hosts.set(lead, "missing");
      expect(await invoke(successor, "lead")).toSatisfy(refused);
      f.hosts.delete(lead);
      expect(await invoke(lead, "critic", successor)).not.toSatisfy(refused);
      expect(await invoke(lead, "reader", successor)).not.toSatisfy(refused);
      expect(await invoke(lead, "lead", successor)).not.toSatisfy(refused);
      expect(f.leads(key)).toEqual([{ thread_id: lead, historical_lead: 1 }, { thread_id: successor, historical_lead: 0 }]);
      expect(f.history(key)).toEqual([expect.stringContaining("(was reader) (by thr_example, lead role tool)")]);
      expect(f.notified()).toEqual([{ threadId: lead, text: expect.stringContaining("thr_successor") }]);
      expect(await invoke(lead, "lead")).toSatisfy(refused);
      expect(await invoke(lead, "qa", reader)).toSatisfy(refused);
      f.hosts.set(lead, { archivedAt: "2026-01-01T00:00:00Z" });
      expect(await invoke(successor, "lead", lead)).toSatisfy(refused);
      expect(await invoke(successor, null, successor)).not.toSatisfy(refused);
      expect(await invoke(reader, "lead")).not.toSatisfy(refused);
    } finally {
      await f.harness.dispose();
    }
  });

  it("refuses a concurrent target correction while the host read was pending", async () => {
    const f = await setup();
    try {
      const key = "EXA-1";
      const target = "thr_example";
      const taskId = f.taskId(key);
      await f.ok("attach", key, "--thread", target);
      let resolveHost!: (value: ReturnType<typeof makeThreadResponse>) => void;
      f.harness.sdk.stub("threads.get", () => new Promise<ReturnType<typeof makeThreadResponse>>((resolve) => { resolveHost = resolve; }));
      const pending = f.harness.callAgentTool(tool, { key, role: "qa" }, { threadId: target } as never);
      await owner(f, taskId, target, "planner");
      resolveHost(makeThreadResponse({ id: target }));
      expect(await pending).toSatisfy(refused);
      expect(f.roles(key)).toEqual([{ thread_id: target, role: "planner" }]);
    } finally {
      await f.harness.dispose();
    }
  });
});
