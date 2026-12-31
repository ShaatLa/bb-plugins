import { describe, expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { SESSION_ROLE_AUTHORIZE_TOOL } from "../session-roles/tool";
import { ATTACH_CREATED_CARD_CHILD_TOOL, CLAIM_CREATED_CARD_LEAD_TOOL, CREATE_FROM_SOURCE_TOOL } from "./tools";
import { createStore } from "../api";
import { getLimit, writeLimit } from "../active-limit/store";
import { splitRelationFacts } from "./store";

const MANAGER = "thr_manager";
const LEAD = "thr_lead";
const GATE = { kind: "plugin", pluginId: "spawn-gate" } as const;
const text = (result: unknown) => (typeof result === "string" ? result : (result as { content: { text: string }[] }).content[0]!.text);
const refused = (result: unknown) => typeof result !== "string" && (result as { isError?: boolean }).isError === true;

async function setup() {
  const host = createFakePluginHost({ pluginId: "work-board" });
  const { bb, harness } = host;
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
  const ok = async (...argv: string[]) => {
    const result = await harness.runCli(argv);
    expect(result, result.stderr + result.stdout).toMatchObject({ exitCode: 0 });
    return result.stdout;
  };
  await ok("project", "create", "--name", "Example", "--prefix", "EXA");
  await ok("project", "create", "--name", "Other", "--prefix", "OTH");
  await ok("create", "--project", "EXA", "--title", "Source card");
  await ok("create", "--project", "EXA", "--title", "Unrelated card");
  db.prepare("UPDATE projects SET linked_bb_project_id = 'proj_example' WHERE prefix = 'EXA'").run();
  const projectId = store.tasks.listProjects().find((project) => project.prefix === "EXA")!.id;
  db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, ?, ?, NULL)").run(projectId, MANAGER, new Date().toISOString());
  const call = (method: string, input: unknown, caller?: typeof GATE) => harness.callRpc(method, input, caller ? { experimental_caller: caller } : undefined) as Promise<any>;
  const taskId = (key: string) => store.tasks.getTaskByKey(key)!.id;
  const tool = (name: string, caller: string | undefined, params: Record<string, unknown>) => harness.callAgentTool(name, params, (caller ? { threadId: caller } : {}) as never);
  const create = async (caller: string, source: string, title: string, requestId = "request-0001", extra: Record<string, unknown> = {}) => {
    const result = await tool(CREATE_FROM_SOURCE_TOOL, caller, { sourceKey: source, title, requestId, ...extra });
    return { result, key: /Created (EXA-\d+)/.exec(text(result))?.[1] };
  };
  const claim = (caller: string, key: string) => tool(CLAIM_CREATED_CARD_LEAD_TOOL, caller, { key });
  const attachChild = (caller: string, key: string, threadId: string, role: string) => tool(ATTACH_CREATED_CARD_CHILD_TOOL, caller, { key, threadId, role });
  /** A host-confirmed child of `parent` in the tracker's bb project. */
  const child = (id: string, parent: string, extra: Record<string, unknown> = {}) => hosts.set(id, { parentThreadId: parent, projectId: "proj_example", ...extra });
  const lead = async (key: string, thread: string) => { await call("taskThreadsAttach", { taskId: taskId(key), threadId: thread, role: "lead" }, GATE); };
  const owner = (key: string, thread: string, role: string | null) => {
    const link = store.tasks.listTaskThreads(taskId(key)).find((entry) => entry.threadId === thread);
    return call("updateTaskThreadRole", { taskId: taskId(key), threadId: thread, role, expected: { role: link?.role ?? null, historicalLead: Boolean(link?.historicalLead) } });
  };
  const authorize = async (params: Record<string, unknown>) => /wbsr_[\w-]+/.exec(text(await tool(SESSION_ROLE_AUTHORIZE_TOOL, MANAGER, params)))![0];
  const tenure = (key: string) => db.prepare("SELECT thread_id, tenure FROM lead_tenure WHERE task_id=?").get(taskId(key)) as { thread_id: string; tenure: string } | undefined;
  const roleOf = (key: string, thread: string) => store.tasks.listTaskThreads(taskId(key)).find((entry) => entry.threadId === thread)?.role;
  const count = (sql: string, ...args: string[]) => (db.prepare(sql).get(...args) as { n: number }).n;
  const bodies = (key: string) => store.tasks.listComments(taskId(key)).map((comment) => comment.body);
  await lead("EXA-1", LEAD);
  const sourceId = taskId("EXA-1");
  return { sourceId, store, host, bb, harness, db, ok, call, tool, create, claim, attachChild, child, lead, owner, authorize, tenure, roleOf, count, bodies, taskId, hosts, projectId };
}
type F = Awaited<ReturnType<typeof setup>>;
const dispose = (f: F) => f.harness.dispose();
/** The lead creates a card from EXA-1; returns its key. */
const split = async (f: F, requestId = "request-0001") => {
  const { key, result } = await f.create(LEAD, "EXA-1", "Split card", requestId);
  expect(result, text(result)).not.toSatisfy(refused);
  return key!;
};

describe("creating a card from a source", () => {
  it.each([0, 1])("records the source card when sourceRequired is %i", async enabled => {
    const f = await setup();
    try {
      f.db.prepare("UPDATE projects SET source_required=? WHERE id=?").run(enabled, f.projectId);
      const key = await split(f);
      const task = (await f.call("getTask", { taskId: f.taskId(key) })).task;
      expect(task.origin).toMatchObject({ kind: "card", cardId: f.sourceId, cardKey: "EXA-1" });
    } finally { await dispose(f); }
  });

  it("publishes strict typed inputs and offers no way to forge a record", async () => {
    const f = await setup();
    try {
      const registered = (name: string) => f.harness.inspection.registrations.agentTools.find((entry) => entry.name === name)!;
      const base = { sourceKey: "EXA-1", title: "Card", requestId: "request-0001" };
      expect(registered(CREATE_FROM_SOURCE_TOOL).parse(base)).toMatchObject({ ok: true });
      for (const extra of [{ agentThreadId: LEAD }, { threadId: LEAD }, { parentTaskId: "x" }, { status: "done" }, { relatedKey: "EXA-2" }, { projectId: "x" }, { requestId: "short" }])
        expect(registered(CREATE_FROM_SOURCE_TOOL).parse({ ...base, ...extra })).toMatchObject({ ok: false });
      expect(registered(CLAIM_CREATED_CARD_LEAD_TOOL).parse({ key: "EXA-3", threadId: LEAD })).toMatchObject({ ok: false });
      expect(registered(ATTACH_CREATED_CARD_CHILD_TOOL).parse({ key: "EXA-3", threadId: "thr_child" })).toMatchObject({ ok: false });
      // No calling thread, a session that is not the lead, and the caller named in an argument all create nothing.
      expect(await f.create(LEAD, "EXA-1", "No caller").then(() => f.tool(CREATE_FROM_SOURCE_TOOL, undefined, base))).toSatisfy(refused);
      await f.ok("attach", "EXA-1", "--thread", "thr_other");
      expect((await f.create("thr_other", "EXA-1", "Not the lead", "request-0002")).result).toSatisfy(refused);
      expect((await f.create("thr_stranger", "EXA-1", "Not attached", "request-0003")).result).toSatisfy(refused);
      expect(f.count("SELECT COUNT(*) AS n FROM card_provenance")).toBe(1);
      // The ordinary create path has no provenance flag: a card made there, even naming the lead, has no record.
      const plain = JSON.parse(await f.ok("create", "--project", "EXA", "--title", "Plain", "--json"));
      expect(f.count("SELECT COUNT(*) AS n FROM card_provenance WHERE target_id=?", plain.task.id)).toBe(0);
      expect((await f.claim(LEAD, plain.task.key))).toSatisfy(refused);
      await f.call("createTask", { projectId: f.projectId, title: "RPC", agentThreadId: LEAD });
      expect(f.count("SELECT COUNT(*) AS n FROM card_provenance")).toBe(1);
    } finally { await dispose(f); }
  });

  it("writes one immutable record with the card, replays an exact retry and refuses a different payload", async () => {
    const f = await setup();
    try {
      const key = await split(f);
      const row = f.db.prepare("SELECT * FROM card_provenance").get() as Record<string, string | null>;
      expect(row).toMatchObject({ source_id: f.taskId("EXA-1"), target_id: f.taskId(key), creator_thread_id: LEAD, source_tenure: f.tenure("EXA-1")!.tenure, voided_at: null, target_lead_used_at: null });
      expect(f.store.tasks.listTaskThreads(f.taskId(key))).toHaveLength(0);
      expect(f.bodies(key).join("\n")).toContain(`Created from EXA-1 by @thread:${LEAD}`);
      expect(f.bodies(key).join("\n")).toContain(String(row.id));
      const cards = f.store.tasks.listTasks({}).length;
      expect(text((await f.create(LEAD, "EXA-1", "Split card")).result)).toContain(`${key} was already created`);
      expect((await f.create(LEAD, "EXA-1", "Other title")).result).toSatisfy(refused);
      expect((await f.create(LEAD, "EXA-1", "Split card", "request-0001", { description: "changed" })).result).toSatisfy(refused);
      expect(f.store.tasks.listTasks({}).length).toBe(cards);
      expect(f.count("SELECT COUNT(*) AS n FROM card_provenance")).toBe(1);
      expect(() => f.db.prepare("UPDATE card_provenance SET source_id = ?").run(f.taskId("EXA-2"))).toThrow(/immutable/);
      expect(() => f.db.prepare("UPDATE card_create_requests SET target_id = 'x'").run()).toThrow(/immutable/);
      // Concurrent retries of a new request make one card.
      const [a, b] = await Promise.all([f.create(LEAD, "EXA-1", "Race", "request-0009"), f.create(LEAD, "EXA-1", "Race", "request-0009")]);
      expect([a.result, b.result].filter((r) => !refused(r))).toHaveLength(2);
      expect(f.count("SELECT COUNT(*) AS n FROM card_provenance")).toBe(2);
      expect(f.count("SELECT COUNT(*) AS n FROM card_create_requests")).toBe(2);
      // Another session with a different request id gets its own card; the lead's retry after a handover is refused.
      await f.ok("attach", "EXA-1", "--thread", "thr_next");
      await f.owner("EXA-1", "thr_next", "lead");
      expect((await f.create(LEAD, "EXA-1", "Split card")).result).toSatisfy(refused);
      // A later move or deletion of the card refuses the replay instead of creating a second one.
      f.db.prepare("DELETE FROM tasks WHERE id=?").run(f.taskId(key));
      await f.owner("EXA-1", LEAD, "lead");
      expect((await f.create(LEAD, "EXA-1", "Split card")).result).toSatisfy(refused);
    } finally { await dispose(f); }
  });

  it("refuses a source that is closed, archived or moved, and a lead the host cannot confirm", async () => {
    const f = await setup();
    try {
      f.hosts.set(LEAD, { archivedAt: Date.now() });
      expect((await f.create(LEAD, "EXA-1", "Unavailable")).result).toSatisfy(refused);
      f.hosts.delete(LEAD);
      f.hosts.set(LEAD, "missing");
      expect((await f.create(LEAD, "EXA-1", "Missing")).result).toSatisfy(refused);
      f.hosts.delete(LEAD);
      f.db.prepare("UPDATE tasks SET archived_at = ? WHERE id=?").run(new Date().toISOString(), f.taskId("EXA-1"));
      expect((await f.create(LEAD, "EXA-1", "Archived source")).result).toSatisfy(refused);
      f.db.prepare("UPDATE tasks SET archived_at = NULL WHERE id=?").run(f.taskId("EXA-1"));
      await f.ok("update", "EXA-1", "--status", "done");
      expect((await f.create(LEAD, "EXA-1", "Closed source")).result).toSatisfy(refused);
      expect(f.count("SELECT COUNT(*) AS n FROM card_provenance")).toBe(0);
      expect(f.count("SELECT COUNT(*) AS n FROM tasks")).toBe(2);
    } finally { await dispose(f); }
  });
});

describe("claiming the lead of a card the session split off", () => {
  it("takes the empty lead slot once, logs the source and relationship, and attaches host-confirmed children", async () => {
    const f = await setup();
    try {
      const key = await split(f);
      const provenance = f.db.prepare("SELECT id FROM card_provenance").get() as { id: string };
      expect(await f.claim(LEAD, key)).not.toSatisfy(refused);
      expect(f.roleOf(key, LEAD)).toBe("lead");
      expect(f.db.prepare("SELECT claim_thread_id, claim_tenure, target_lead_used_at FROM card_provenance").get()).toMatchObject({ claim_thread_id: LEAD, claim_tenure: f.tenure(key)!.tenure, target_lead_used_at: expect.any(String) });
      const log = f.bodies(key).filter((body) => body.includes("created-card claim"));
      expect(log).toHaveLength(1);
      expect(log[0]).toContain("source EXA-1");
      expect(log[0]).toContain(provenance.id);
      // An identical retry changes nothing and writes nothing.
      const before = f.bodies(key).length;
      expect(text(await f.claim(LEAD, key))).toContain("already lead");
      expect(f.bodies(key)).toHaveLength(before);

      f.child("thr_planner", LEAD);
      expect(await f.attachChild(LEAD, key, "thr_planner", "planner")).not.toSatisfy(refused);
      expect(f.roleOf(key, "thr_planner")).toBe("planner");
      expect(f.bodies(key).join("\n")).toMatch(/thr_planner changed from none to planner \(by thr_lead, created-card attach; source EXA-1, relationship /);
      const after = f.bodies(key).length;
      expect(text(await f.attachChild(LEAD, key, "thr_planner", "planner"))).toContain("nothing was changed");
      expect(f.bodies(key)).toHaveLength(after);
      // An empty role of an already attached child is filled; another role, lead and an unknown role are refused.
      f.child("thr_critic", LEAD);
      await f.ok("attach", key, "--thread", "thr_critic");
      expect(await f.attachChild(LEAD, key, "thr_critic", "critic")).not.toSatisfy(refused);
      expect(f.roleOf(key, "thr_critic")).toBe("critic");
      expect(await f.attachChild(LEAD, key, "thr_critic", "qa")).toSatisfy(refused);
      expect(await f.attachChild(LEAD, key, "thr_critic", "lead")).toSatisfy(refused);
      f.child("thr_new", LEAD);
      expect(await f.attachChild(LEAD, key, "thr_new", "wizard")).toSatisfy(refused);
      expect(f.roleOf(key, "thr_new")).toBeUndefined();
      // The caller cannot attach itself, and nobody else can attach.
      expect(await f.attachChild(LEAD, key, LEAD, "qa")).toSatisfy(refused);
      f.child("thr_second", "thr_planner");
      expect(await f.attachChild("thr_planner", key, "thr_second", "scout")).toSatisfy(refused);
      expect(f.roleOf(key, "thr_second")).toBeUndefined();
    } finally { await dispose(f); }
  });

  it("confirms the child with the host: parent, availability and project", async () => {
    const f = await setup();
    try {
      const key = await split(f);
      expect(await f.claim(LEAD, key)).not.toSatisfy(refused);
      const cases: [string, Record<string, unknown> | "missing"][] = [
        ["grandchild", { parentThreadId: "thr_planner", projectId: "proj_example" }],
        ["unrelated", { parentThreadId: null, projectId: "proj_example" }],
        ["other-project", { parentThreadId: LEAD, projectId: "proj_other" }],
        ["archived", { parentThreadId: LEAD, projectId: "proj_example", archivedAt: Date.now() }],
        ["stopping", { parentThreadId: LEAD, projectId: "proj_example", status: "stopping" }],
        ["missing", "missing"],
      ];
      for (const [id, state] of cases) {
        f.hosts.set(`thr_${id.replace("-", "_")}`, state);
        expect(await f.attachChild(LEAD, key, `thr_${id.replace("-", "_")}`, "executor"), id).toSatisfy(refused);
      }
      expect(f.count("SELECT COUNT(*) AS n FROM task_threads WHERE task_id=?", f.taskId(key))).toBe(1);
      // A tracker without a linked bb project confirms nothing.
      f.db.prepare("UPDATE projects SET linked_bb_project_id = NULL WHERE prefix = 'EXA'").run();
      f.child("thr_ok", LEAD);
      expect(await f.attachChild(LEAD, key, "thr_ok", "executor")).toSatisfy(refused);
    } finally { await dispose(f); }
  });

  it("refuses a child when the tracker is relinked while the host and facts are read, and writes nothing", async () => {
    for (const sameRole of [false, true]) {
      const f = await setup();
      try {
        const key = await split(f);
        expect(await f.claim(LEAD, key)).not.toSatisfy(refused);
        f.child("thr_kid", LEAD);
        if (sameRole) expect(await f.attachChild(LEAD, key, "thr_kid", "executor")).not.toSatisfy(refused);
        const { revision } = getLimit(f.db, f.projectId);
        writeLimit(f.db, f.projectId, 10, revision);
        let relinked = false;
        // The facts read of the limit check runs after the host reads; the tracker moves to another bb project meanwhile.
        f.harness.sdk.stub("threads.list", async () => { relinked = true; f.db.prepare("UPDATE projects SET linked_bb_project_id = 'proj_relinked' WHERE prefix = 'EXA'").run(); return []; });
        const links = f.count("SELECT COUNT(*) AS n FROM task_threads WHERE task_id=?", f.taskId(key));
        const history = f.bodies(key).length;
        const result = await f.attachChild(LEAD, key, "thr_kid", sameRole ? "executor" : "planner");
        expect(relinked).toBe(true);
        expect(result, text(result)).toSatisfy(refused);
        expect(text(result)).toMatch(/bb project/);
        expect(f.count("SELECT COUNT(*) AS n FROM task_threads WHERE task_id=?", f.taskId(key))).toBe(links);
        expect(f.roleOf(key, "thr_kid")).toBe(sameRole ? "executor" : undefined);
        expect(f.bodies(key)).toHaveLength(history);
      } finally { await dispose(f); }
    }
  });

  it("claims only while the source is open, and attaches after the source closes only if the claim came first", async () => {
    const f = await setup();
    try {
      const first = await split(f, "request-0001");
      const second = await split(f, "request-0002");
      expect(await f.claim(LEAD, first)).not.toSatisfy(refused);
      f.db.prepare("UPDATE tasks SET archived_at = ? WHERE id=?").run(new Date().toISOString(), f.taskId("EXA-1"));
      expect(await f.claim(LEAD, second)).toSatisfy(refused);
      expect(f.tenure(second)).toBeUndefined();
      f.child("thr_late", LEAD);
      expect(await f.attachChild(LEAD, first, "thr_late", "executor")).not.toSatisfy(refused);
      f.db.prepare("UPDATE tasks SET archived_at = NULL WHERE id=?").run(f.taskId("EXA-1"));
      await f.ok("update", "EXA-1", "--status", "done");
      expect(await f.claim(LEAD, second)).toSatisfy(refused);
      f.child("thr_later", LEAD);
      expect(await f.attachChild(LEAD, first, "thr_later", "qa")).not.toSatisfy(refused);
      // A closed or archived target takes no child.
      f.db.prepare("UPDATE tasks SET archived_at = ? WHERE id=?").run(new Date().toISOString(), f.taskId(first));
      f.child("thr_x", LEAD);
      expect(await f.attachChild(LEAD, first, "thr_x", "qa")).toSatisfy(refused);
    } finally { await dispose(f); }
  });

  it("never replaces an occupied slot, refuses a card that already had a lead, and lets only the creator claim", async () => {
    const f = await setup();
    try {
      const occupied = await split(f, "request-0001");
      await f.ok("attach", occupied, "--thread", "thr_owner_pick");
      await f.owner(occupied, "thr_owner_pick", "lead");
      expect(await f.claim(LEAD, occupied)).toSatisfy(refused);
      expect(f.tenure(occupied)!.thread_id).toBe("thr_owner_pick");
      expect(f.roleOf(occupied, LEAD)).toBeUndefined();
      // Vacant again, the slot has been used: the record no longer grants it.
      await f.owner(occupied, "thr_owner_pick", null);
      expect(await f.claim(LEAD, occupied)).toSatisfy(refused);
      expect(text(await f.claim(LEAD, occupied))).toMatch(/already used/);
      expect(f.roleOf(occupied, LEAD)).toBeUndefined();
      // Another lead of the source is not the creator.
      const mine = await split(f, "request-0002");
      await f.ok("attach", "EXA-1", "--thread", "thr_next");
      expect(await f.claim("thr_next", mine)).toSatisfy(refused);
      await f.owner("EXA-1", "thr_next", "lead");
      expect(await f.claim("thr_next", mine)).toSatisfy(refused);
      expect(await f.claim(LEAD, mine)).toSatisfy(refused);
      // The source lead returning is a new tenure: the old proof stays refused, and a new split is allowed.
      await f.owner("EXA-1", LEAD, "lead");
      expect(await f.claim(LEAD, mine)).toSatisfy(refused);
      const fresh = await split(f, "request-0003");
      expect(await f.claim(LEAD, fresh)).not.toSatisfy(refused);
      // A claim from an attachment that holds another role or is a former lead is refused and writes nothing.
      const other = await split(f, "request-0004");
      await f.ok("attach", other, "--thread", LEAD);
      f.db.prepare("UPDATE task_threads SET role='executor' WHERE task_id=? AND thread_id=?").run(f.taskId(other), LEAD);
      expect(await f.claim(LEAD, other)).toSatisfy(refused);
      f.db.prepare("UPDATE task_threads SET role='lead', historical_lead=1 WHERE task_id=? AND thread_id=?").run(f.taskId(other), LEAD);
      expect(await f.claim(LEAD, other)).toSatisfy(refused);
      expect(f.tenure(other)).toBeUndefined();
    } finally { await dispose(f); }
  });

  it("keeps a chain edge-local: only the lead of the immediate source can split or claim", async () => {
    const f = await setup();
    try {
      const middle = await split(f);
      expect(await f.claim(LEAD, middle)).not.toSatisfy(refused);
      // The owner hands the middle card to another session.
      await f.ok("attach", middle, "--thread", "thr_mid");
      await f.owner(middle, "thr_mid", "lead");
      expect((await f.create(LEAD, middle, "Root tries", "request-0005")).result).toSatisfy(refused);
      const { key: leaf } = await f.create("thr_mid", middle, "Leaf", "request-0006");
      expect(leaf).toBeDefined();
      expect(await f.claim(LEAD, leaf!)).toSatisfy(refused);
      expect(await f.claim("thr_mid", leaf!)).not.toSatisfy(refused);
      // The former claimer lost the target: its claim and its attach authority are gone, and returning does not revive them.
      f.child("thr_kid", LEAD);
      expect(await f.attachChild(LEAD, middle, "thr_kid", "executor")).toSatisfy(refused);
      await f.owner(middle, LEAD, "lead");
      expect(await f.claim(LEAD, middle)).toSatisfy(refused);
      expect(await f.attachChild(LEAD, middle, "thr_kid", "executor")).not.toSatisfy(refused);
      expect(splitRelationFacts(f.db, createStore(f.bb).tasks, f.taskId(middle))).toMatchObject({ sourceId: f.taskId("EXA-1"), targetId: f.taskId(middle), sourceLead: LEAD, targetLead: LEAD });
      expect(splitRelationFacts(f.db, createStore(f.bb).tasks, f.taskId("EXA-1"))).toBeNull();
    } finally { await dispose(f); }
  });

  it("voids the record when either card changes tracker, and never revives it after a move out and back", async () => {
    const f = await setup();
    try {
      const target = await split(f, "request-0001");
      const kept = await split(f, "request-0002");
      const targetId = f.taskId(target);
      await f.ok("move", target, "--project", "OTH");
      const movedKey = f.store.tasks.getTask(targetId)!.key;
      expect(movedKey).toMatch(/^OTH-/);
      expect(await f.claim(LEAD, movedKey)).toSatisfy(refused);
      await f.ok("move", movedKey, "--project", "EXA");
      const backKey = f.store.tasks.getTask(targetId)!.key;
      expect(await f.claim(LEAD, backKey)).toSatisfy(refused);
      expect(text(await f.claim(LEAD, backKey))).toMatch(/void/);
      // The replay of the request is refused too; no second card appears.
      const cards = f.store.tasks.listTasks({}).length;
      expect((await f.create(LEAD, "EXA-1", "Split card", "request-0001")).result).toSatisfy(refused);
      expect(f.store.tasks.listTasks({}).length).toBe(cards);
      // The source moving out and back voids its other edges.
      const sourceId = f.taskId("EXA-1");
      await f.ok("move", "EXA-1", "--project", "OTH");
      const out = f.store.tasks.getTask(sourceId)!.key;
      await f.ok("move", out, "--project", "EXA");
      expect(await f.claim(LEAD, kept)).toSatisfy(refused);
      expect(f.count("SELECT COUNT(*) AS n FROM card_provenance WHERE voided_at IS NULL")).toBe(0);
    } finally { await dispose(f); }
  });

  it("stays refused at the active-card limit after the owner assigned a role above it, with nothing written", async () => {
    const f = await setup();
    try {
      const key = await split(f);
      await f.lead("EXA-2", "thr_busy");
      // A lead on a card still in Backlog holds no slot, so both leading cards are in work.
      for (const busy of ["EXA-1", "EXA-2"]) f.store.tasks.updateTask(f.taskId(busy), { status: "in_progress" });
      const { revision } = getLimit(f.db, f.projectId);
      expect(writeLimit(f.db, f.projectId, 2, revision).status).toBe("saved");
      // The owner-app route admits one more role above the full limit on an unrelated card ...
      const extra = JSON.parse(await f.ok("create", "--project", "EXA", "--title", "Third card", "--json")).task.key as string;
      f.store.tasks.updateTask(f.taskId(extra), { status: "in_progress" });
      await f.ok("attach", extra, "--thread", "thr_extra");
      await f.call("updateTaskThreadRole", { taskId: f.taskId(extra), threadId: "thr_extra", role: "lead", expected: { role: null, historicalLead: false }, overLimitConfirmation: { allowOverLimit: true, projectId: f.projectId } });
      expect(f.count("SELECT COUNT(*) AS n FROM active_card_audit WHERE actor=?", "owner-app route (caller unverified)")).toBe(1);
      // ... and the native claim of the created card is refused all the same.
      const result = await f.claim(LEAD, key);
      expect(result).toSatisfy(refused);
      expect(text(result)).toMatch(/project_active_card_limit/);
      expect(f.roleOf(key, LEAD)).toBeUndefined();
      expect(f.store.tasks.listTaskThreads(f.taskId(key))).toHaveLength(0);
      expect(f.count("SELECT COUNT(*) AS n FROM active_card_audit WHERE actor=?", "owner-app route (caller unverified)")).toBe(1);
    } finally { await dispose(f); }
  });

  it("is refused at the project's active-card limit with nothing written", async () => {
    const f = await setup();
    try {
      const key = await split(f);
      await f.lead("EXA-2", "thr_busy");
      // A lead on a card still in Backlog holds no slot, so both leading cards are in work.
      for (const busy of ["EXA-1", "EXA-2"]) f.store.tasks.updateTask(f.taskId(busy), { status: "in_progress" });
      const { revision } = getLimit(f.db, f.projectId);
      expect(writeLimit(f.db, f.projectId, 2, revision).status).toBe("saved");
      const result = await f.claim(LEAD, key);
      expect(result).toSatisfy(refused);
      expect(text(result)).toMatch(/project_active_card_limit/);
      expect(f.roleOf(key, LEAD)).toBeUndefined();
      expect(f.store.tasks.listTaskThreads(f.taskId(key))).toHaveLength(0);
      // Nothing was spent: with the limit off, the same claim goes through.
      const { revision: next } = getLimit(f.db, f.projectId);
      writeLimit(f.db, f.projectId, null, next);
      expect(await f.claim(LEAD, key)).not.toSatisfy(refused);
    } finally { await dispose(f); }
  });
});

const ROLE_TOOL = "work_board_set_card_session_role";

describe("the lead tenure and the first-lead stamp follow every writer of the lead slot", () => {
  type Writer = { name: string; away: (f: F) => Promise<void>; back: (f: F) => Promise<void> };
  const grant = (f: F, key: string, thread: string, role: string, kind: "attach" | "correct") => f.authorize({ kind, key, threadId: thread, role });
  // Each writer takes the source card's lead away from LEAD and puts the same session back.
  const writers: Writer[] = [
    { name: "owner picker", away: async (f) => { await f.ok("attach", "EXA-1", "--thread", "thr_x"); await f.owner("EXA-1", "thr_x", "lead"); }, back: async (f) => { await f.owner("EXA-1", LEAD, "lead"); } },
    { name: "owner picker clearing the role", away: async (f) => { await f.owner("EXA-1", LEAD, null); }, back: async (f) => { await f.owner("EXA-1", LEAD, "lead"); } },
    { name: "manager correct grant", away: async (f) => { await f.ok("attach", "EXA-1", "--thread", "thr_x"); await f.ok("threads", "set-role", "EXA-1", "--thread", "thr_x", "--role", "lead", "--authorization", await grant(f, "EXA-1", "thr_x", "lead", "correct")); }, back: async (f) => { await f.ok("threads", "set-role", "EXA-1", "--thread", LEAD, "--role", "lead", "--authorization", await grant(f, "EXA-1", LEAD, "lead", "correct")); } },
    { name: "manager attach grant", away: async (f) => { await f.ok("attach", "EXA-1", "--thread", "thr_x", "--role", "lead", "--authorization", await grant(f, "EXA-1", "thr_x", "lead", "attach")); }, back: async (f) => { await f.owner("EXA-1", LEAD, "lead"); } },
    { name: "Spawn Gate attach", away: async (f) => { await f.call("taskThreadsAttach", { taskId: f.taskId("EXA-1"), threadId: "thr_x", role: "lead" }, GATE); }, back: async (f) => { await f.owner("EXA-1", LEAD, "lead"); } },
    { name: "native lead handover and self-assign", away: async (f) => { await f.ok("attach", "EXA-1", "--thread", "thr_x"); await f.tool(ROLE_TOOL, LEAD, { key: "EXA-1", role: "lead", threadId: "thr_x" }); }, back: async (f) => { await f.tool(ROLE_TOOL, "thr_x", { key: "EXA-1", role: "lead", threadId: LEAD }); } },
    { name: "native lead clearing its own role", away: async (f) => { await f.tool(ROLE_TOOL, LEAD, { key: "EXA-1", role: null, threadId: LEAD }); }, back: async (f) => { await f.tool(ROLE_TOOL, LEAD, { key: "EXA-1", role: "lead" }); } },
    { name: "detach", away: async (f) => { await f.call("taskThreadsDetach", { taskId: f.taskId("EXA-1"), threadId: LEAD }); }, back: async (f) => { await f.lead("EXA-1", LEAD); } },
    { name: "lifecycle retire (a deleted link)", away: async (f) => { f.db.prepare("DELETE FROM task_threads WHERE task_id=? AND thread_id=?").run(f.taskId("EXA-1"), LEAD); }, back: async (f) => { await f.lead("EXA-1", LEAD); } },
    { name: "former-lead flag flip", away: async (f) => { f.db.prepare("UPDATE task_threads SET historical_lead=1 WHERE task_id=? AND thread_id=?").run(f.taskId("EXA-1"), LEAD); }, back: async (f) => { f.db.prepare("UPDATE task_threads SET historical_lead=0 WHERE task_id=? AND thread_id=?").run(f.taskId("EXA-1"), LEAD); } },
    { name: "task move out and back", away: async (f) => { await f.ok("move", "EXA-1", "--project", "OTH"); }, back: async (f) => { const key = f.store.tasks.getTask(f.sourceId)!.key; await f.ok("move", key, "--project", "EXA"); } },
  ];

  it.each(writers)("rotates lead tenure across role writers: $name", async (writer) => {
    const f = await setup();
    try {
      const key = await split(f);
      const sourceId = f.taskId("EXA-1");
      const stored = () => f.db.prepare("SELECT thread_id, tenure FROM lead_tenure WHERE task_id=?").get(sourceId) as { thread_id: string; tenure: string } | undefined;
      const before = stored()!;
      expect(before.thread_id).toBe(LEAD);
      await writer.away(f);
      const away = stored();
      if (writer.name !== "task move out and back") expect(away?.tenure).not.toBe(before.tenure);
      await writer.back(f);
      // The same session leads again, in a new term; the proof of the earlier term is refused.
      const back = stored();
      expect(back?.thread_id, writer.name).toBe(LEAD);
      if (writer.name !== "task move out and back") expect(back!.tenure).not.toBe(before.tenure);
      const claimKey = f.store.tasks.getTask(f.taskId(key))!.key;
      const result = await f.claim(LEAD, claimKey);
      expect(result, text(result)).toSatisfy(refused);
      expect(f.tenure(claimKey)).toBeUndefined();
    } finally { await dispose(f); }
  });

  it("keeps the term while only the live status or other fields of the link change", async () => {
    const f = await setup();
    try {
      const before = f.tenure("EXA-1")!;
      f.db.prepare("UPDATE task_threads SET live_status='working', title='Renamed' WHERE task_id=? AND thread_id=?").run(f.taskId("EXA-1"), LEAD);
      await f.owner("EXA-1", LEAD, "lead");
      expect(f.tenure("EXA-1")).toEqual(before);
      const key = await split(f);
      expect(await f.claim(LEAD, key)).not.toSatisfy(refused);
    } finally { await dispose(f); }
  });

  const assigners: { name: string; assign: (f: F, key: string) => Promise<void> }[] = [
    { name: "owner picker", assign: async (f, key) => { await f.ok("attach", key, "--thread", "thr_x"); await f.owner(key, "thr_x", "lead"); } },
    { name: "manager attach grant", assign: async (f, key) => { await f.ok("attach", key, "--thread", "thr_x", "--role", "lead", "--authorization", await f.authorize({ kind: "attach", key, threadId: "thr_x", role: "lead" })); } },
    { name: "manager correct grant", assign: async (f, key) => { await f.ok("attach", key, "--thread", "thr_x"); await f.ok("threads", "set-role", key, "--thread", "thr_x", "--role", "lead", "--authorization", await f.authorize({ kind: "correct", key, threadId: "thr_x", role: "lead" })); } },
    { name: "Spawn Gate attach", assign: async (f, key) => { await f.call("taskThreadsAttach", { taskId: f.taskId(key), threadId: "thr_x", role: "lead" }, GATE); } },
    { name: "native self assignment", assign: async (f, key) => { expect((await f.harness.runCli(["attach", key], { threadId: "thr_x" })).exitCode).toBe(0); expect(await f.tool(ROLE_TOOL, "thr_x", { key, role: "lead" })).not.toSatisfy(refused); } },
    { name: "ordinary raw link write", assign: async (f, key) => { await f.ok("attach", key, "--thread", "thr_x"); f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=? AND thread_id='thr_x'").run(f.taskId(key)); } },
  ];

  it.each(assigners)("consumes the first lead of a created card: $name", async (writer) => {
    const f = await setup();
    try {
      const key = await split(f);
      await writer.assign(f, key);
      expect(f.tenure(key)?.thread_id).toBe("thr_x");
      // Vacant again, by the same writer's removal or a plain one: the special claim stays refused and the stamp stays.
      f.db.prepare("DELETE FROM task_threads WHERE task_id=? AND thread_id='thr_x'").run(f.taskId(key));
      expect(f.tenure(key)).toBeUndefined();
      const result = await f.claim(LEAD, key);
      expect(text(result)).toMatch(/already used/);
      expect(() => f.db.prepare("UPDATE card_provenance SET target_lead_used_at = NULL").run()).toThrow(/monotonic/);
      expect(f.roleOf(key, LEAD)).toBeUndefined();
    } finally { await dispose(f); }
  });

  it("does not let a claim survive a later handover, clearing or return of the target lead", async () => {
    for (const change of ["handover", "clear", "delete"] as const) {
      const f = await setup();
      try {
        const key = await split(f);
        expect(await f.claim(LEAD, key)).not.toSatisfy(refused);
        const claimed = f.tenure(key)!;
        if (change === "handover") { await f.ok("attach", key, "--thread", "thr_x"); await f.owner(key, "thr_x", "lead"); }
        if (change === "clear") await f.owner(key, LEAD, null);
        if (change === "delete") f.db.prepare("DELETE FROM task_threads WHERE task_id=? AND thread_id=?").run(f.taskId(key), LEAD);
        expect(await f.claim(LEAD, key), change).toSatisfy(refused);
        // The owner puts the session back: a new term, so the earlier claim is not in force and the claim is refused as used.
        if (change === "handover") await f.owner(key, LEAD, "lead"); else await f.lead(key, LEAD);
        expect(f.tenure(key)!.tenure).not.toBe(claimed.tenure);
        expect(text(await f.claim(LEAD, key))).not.toContain("already lead");
        f.child("thr_kid", LEAD);
        // A current lead of a recorded card may attach its child, however it became lead.
        expect(await f.attachChild(LEAD, key, "thr_kid", "executor")).not.toSatisfy(refused);
        f.child("thr_other_kid", "thr_x");
        expect(await f.attachChild("thr_x", key, "thr_other_kid", "executor")).toSatisfy(refused);
      } finally { await dispose(f); }
    }
  });
});
