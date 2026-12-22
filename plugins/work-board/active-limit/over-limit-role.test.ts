import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { MANAGER } from "../attention/fixtures";
import { registerDelegation } from "../delegate";
import { issueGrant } from "../session-roles/grants";
import { writeAgentRole } from "../session-roles/service";
import { fixture as baseFixture, fixtures } from "../schedule/fixture";
import { OVER_LIMIT_ACTOR } from "../shared/active-limit";
import { readWorkFacts } from "./occupancy";
import { getLimit, listAudit, OVER_LIMIT_PATH_HOLDER, OVER_LIMIT_PATH_NO_SLOT, OVER_LIMIT_PATH_UNVERIFIED } from "./store";
import { sweepActiveLimits } from "./index";
import { stubTurns } from "./focus-fixture";

afterEach(async () => { vi.restoreAllMocks(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

type F = ReturnType<typeof baseFixture>;
const idleHost = (f: F, archived: string[] = []) => f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) =>
  (threadIds ?? []).map((id) => makeThreadResponse({ id, status: "idle", ...(archived.includes(id) ? { archivedAt: 1 } : {}) } as never)));
const fixture = () => { const f = baseFixture(); f.world.installed = false; idleHost(f); registerDelegation(f.bb, f.store); return f; };
const setLimit = async (f: F, limit: number | null, projectId = f.tracker.id) => {
  const { revision } = getLimit(f.db, projectId);
  expect((await f.call("updateActiveCardLimit", { projectId, limit, expectedRevision: revision })).status).toBe("saved");
};
const link = (f: F, taskId: string, threadId: string, liveStatus: "idle" | "working" = "idle", role: string | null = null) => {
  f.store.tasks.upsertTaskThread({ taskId, threadId, presetName: "Attached", title: threadId, liveStatus, linkOrigin: "manual" });
  if (role) f.db.prepare("UPDATE task_threads SET role=? WHERE task_id=? AND thread_id=?").run(role, taskId, threadId);
};
/** A card with an idle available current lead: it holds one slot. */
const withLead = (f: F, title: string, threadId = `thr_lead_${title.toLowerCase()}`) => { const task = f.card(title); link(f, task.id, threadId, "idle", "lead"); return { task, threadId }; };
const roleOf = (f: F, taskId: string, threadId: string) => f.store.tasks.getTaskThreadByThreadId(taskId, threadId)?.role ?? null;
const audit = (f: F) => listAudit(f.db, f.tracker.id, 100).reverse();
const exceptions = (f: F) => audit(f).filter((entry) => entry.actor === OVER_LIMIT_ACTOR);
const history = (f: F, taskId: string) => f.store.tasks.listComments(taskId).filter((comment) => comment.kind === "system").map((comment) => comment.body);
const picker = (role: string | null, expected: { role: string | null; historicalLead: boolean } = { role: null, historicalLead: false }) => (taskId: string, threadId: string) => ({ taskId, threadId, role, expected });
const confirmed = (f: F, input: ReturnType<ReturnType<typeof picker>>, projectId = f.tracker.id) => ({ ...input, overLimitConfirmation: { allowOverLimit: true as const, projectId } });
const holder = async (f: F, taskId: string) => (await f.call("getActiveCardLimit", { projectId: f.tracker.id })).holders.find((entry: { taskId: string }) => entry.taskId === taskId);
/** The host's shared thread reads last about a second; a role write changes the link they were bound to, so the next read waits it out (a refresh of the host metadata). */
const hostRefresh = () => new Promise((resolve) => setTimeout(resolve, 1_100));
const LIMIT_REFUSAL = /^project_active_card_limit:/;

describe("an owner-app role assigned above a full active-card limit", () => {
  it("refuses without the confirmation, then assigns the lead with it, records it everywhere and keeps later starts waiting", async () => {
    const f = fixture();
    withLead(f, "Held");
    const target = f.card("Target");
    link(f, target.id, "thr_target");
    const other = f.card("Other");
    link(f, other.id, "thr_other");
    await setLimit(f, 1);
    const request = picker("lead")(target.id, "thr_target");

    await expect(f.call("updateTaskThreadRole", request)).rejects.toThrow(LIMIT_REFUSAL);
    expect(roleOf(f, target.id, "thr_target")).toBeNull();
    expect(history(f, target.id)).toEqual([]);
    expect(exceptions(f)).toEqual([]);

    // The host read is complete and the idle roleless worker already counts as card work, so the count after the write is verified.
    const host = await readWorkFacts(f.bb, f.store, f.tracker.id);
    expect(host.verified).toBe(true);
    // The menu has been read once before, so the slot the write gives is seen as new and gets its origin.
    await f.call("getActiveCardLimit", { projectId: f.tracker.id });
    await f.call("updateTaskThreadRole", confirmed(f, request));

    expect(roleOf(f, target.id, "thr_target")).toBe("lead");
    expect(history(f, target.id)).toEqual([expect.stringMatching(new RegExp(`^Active-card limit exception on ${target.key}: role lead assigned to @thread:thr_target above the limit \\(project active-card limit: 1 of 1 slots in use before this write; 2 of 1 after it, and the card holds a slot\\) by owner-app route \\(caller unverified\\), owner app\\.`))]);
    expect(exceptions(f)).toEqual([
      expect.objectContaining({ outcome: "admitted", path: OVER_LIMIT_PATH_HOLDER, taskKey: target.key, occupancy: 2, limit: 1 }),
      expect.objectContaining({ outcome: "overage", occupancy: 2, cause: expect.stringMatching(/^owner_app_role_exception:/) }),
    ]);
    expect(getLimit(f.db, f.tracker.id).overageCause).toBe("owner_app_role_exception");

    await hostRefresh();
    const entry = await holder(f, target.id);
    expect(entry).toMatchObject({ reasons: ["lead"], overLimitAssignedAt: exceptions(f)[0]!.at });
    expect(entry.origin).toMatchObject({ path: OVER_LIMIT_PATH_HOLDER });
    expect(entry.origin.path).toContain("owner-app route (caller unverified)");
    const menu = await f.call("getActiveCardLimit", { projectId: f.tracker.id });
    expect([menu.count, menu.limit, menu.overLimit]).toEqual([2, 1, true]);

    // The next start of a different card still waits.
    await expect(f.call("updateTaskThreadRole", picker("lead")(other.id, "thr_other"))).rejects.toThrow(LIMIT_REFUSAL);

    // The sweep keeps the cause of the open episode and clears it as usual.
    await sweepActiveLimits(f.bb, f.store);
    expect(getLimit(f.db, f.tracker.id).overageCause).toBe("owner_app_role_exception");
    f.store.tasks.updateTask(target.id, { status: "done" });
    await sweepActiveLimits(f.bb, f.store);
    expect(getLimit(f.db, f.tracker.id).overageSince).toBeNull();
    expect(audit(f).filter((row) => row.outcome === "overage_cleared").map((row) => row.cause)).toEqual([expect.stringContaining("owner_app_role_exception")]);
  });

  it("assigns a normal, unmarked role when space opened before the confirmation", async () => {
    const f = fixture();
    const held = withLead(f, "Held");
    const target = f.card("Target");
    link(f, target.id, "thr_target");
    await setLimit(f, 2);
    await setLimit(f, 1);
    f.store.tasks.updateTask(held.task.id, { status: "done" });
    await f.call("updateTaskThreadRole", confirmed(f, picker("lead")(target.id, "thr_target")));
    expect(roleOf(f, target.id, "thr_target")).toBe("lead");
    expect(exceptions(f)).toEqual([]);
    expect(history(f, target.id)).toEqual([]);
    expect(audit(f).filter((row) => row.taskKey === target.key)).toEqual([expect.objectContaining({ outcome: "admitted", actor: "owner (owner app)" })]);
    expect(getLimit(f.db, f.tracker.id).overageSince).toBeNull();
  });

  it("gives a no-op, a roleless change and a card that already holds a slot no exception", async () => {
    const f = fixture();
    const held = withLead(f, "Held");
    const worker = f.card("Worker");
    link(f, worker.id, "thr_worker", "idle", "planner");
    await setLimit(f, 1);
    await f.call("updateTaskThreadRole", confirmed(f, picker("planner", { role: "planner", historicalLead: false })(worker.id, "thr_worker")));
    await f.call("updateTaskThreadRole", confirmed(f, picker(null, { role: "planner", historicalLead: false })(worker.id, "thr_worker")));
    // The held card's own lead changes: it already holds its slot, so it needs no new one.
    link(f, held.task.id, "thr_second");
    await f.call("updateTaskThreadRole", confirmed(f, picker("lead")(held.task.id, "thr_second")));
    expect(roleOf(f, held.task.id, "thr_second")).toBe("lead");
    expect(exceptions(f)).toEqual([]);
    expect(history(f, worker.id).filter((body) => body.startsWith("Active-card limit exception"))).toEqual([]);
    expect(getLimit(f.db, f.tracker.id).overageSince).toBeNull();
  });

  it("records an idle configured non-lead as audited history that changes neither the count nor the holder list", async () => {
    const f = fixture();
    const held = withLead(f, "Held");
    const target = f.card("Target");
    link(f, target.id, "thr_target");
    await setLimit(f, 1);
    await f.call("updateTaskThreadRole", confirmed(f, picker("executor")(target.id, "thr_target")));
    expect(roleOf(f, target.id, "thr_target")).toBe("executor");
    const menu = await f.call("getActiveCardLimit", { projectId: f.tracker.id });
    expect([menu.count, menu.holders.map((entry: { key: string }) => entry.key)]).toEqual([1, [held.task.key]]);
    expect(await holder(f, target.id)).toBeUndefined();
    expect(exceptions(f)).toEqual([expect.objectContaining({ outcome: "admitted", path: OVER_LIMIT_PATH_NO_SLOT, taskKey: target.key, occupancy: 1, cause: expect.stringContaining("1 of 1 after it, and the card holds no slot") })]);
    expect(menu.audit.some((row: { actor: string }) => row.actor === OVER_LIMIT_ACTOR)).toBe(true);
    expect(history(f, target.id)).toEqual([expect.stringContaining("role executor assigned to @thread:thr_target above the limit")]);
    expect(getLimit(f.db, f.tracker.id).overageSince).toBeNull();
  });

  it("claims no count after a write that changes worker qualification, and the menu then shows the card with its date", async () => {
    const f = fixture();
    withLead(f, "Held");
    const target = f.card("Target");
    // A manager link is never card work: ordinary occupancy leaves it out. As an executor on a working session it qualifies.
    link(f, target.id, "thr_target", "working", "manager");
    await setLimit(f, 1);
    const working = async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map((id) => makeThreadResponse({ id, status: id === "thr_target" ? "active" : "idle", ...(id === "thr_target" ? { runtime: { displayStatus: "active" } } : {}) } as never));
    f.harness.sdk.stub("threads.list", working as never);
    stubTurns(f.harness, { thr_target: { card: target.id } });
    f.harness.sdk.stub("threads.interactions.list", async () => [] as never);
    f.harness.sdk.stub("threads.queuedMessages.list", async () => [] as never);
    expect((await readWorkFacts(f.bb, f.store, f.tracker.id)).verified).toBe(true);
    expect(await holder(f, target.id)).toBeUndefined();

    await f.call("updateTaskThreadRole", confirmed(f, picker("executor", { role: "manager", historicalLead: false })(target.id, "thr_target")));
    // Nothing is said about the card's slot or the overage: only what was observed before the write.
    expect(exceptions(f)).toEqual([expect.objectContaining({ outcome: "admitted", path: OVER_LIMIT_PATH_UNVERIFIED, occupancy: null, cause: expect.stringContaining("1 of 1 slots in use before this write; whether the card holds a slot is not verified") })]);
    expect(exceptions(f)[0]!.cause).not.toMatch(/holds no slot|holds a slot\b(?! is not)|new starts wait/);
    expect(exceptions(f)[0]!.path).toContain("owner-app route (caller unverified)");
    // Nothing is said about the cause of an overage the write may have opened.
    expect(getLimit(f.db, f.tracker.id).overageSince).toBeNull();
    expect(audit(f).some((row) => row.outcome === "overage")).toBe(false);

    await hostRefresh();
    const entry = await holder(f, target.id);
    expect(entry).toMatchObject({ reasons: ["work"], overLimitAssignedAt: exceptions(f)[0]!.at });
    // The fresh menu counts the card, but the unverified write is never offered as where its slot came from.
    expect(entry.origin).toBeNull();
    expect((await f.call("getActiveCardLimit", { projectId: f.tracker.id })).count).toBe(2);
  });

  it("keeps the episode of an overage the sweep already opened, and one it cannot attribute", async () => {
    const f = fixture();
    withLead(f, "Held");
    const target = f.card("Target");
    link(f, target.id, "thr_target");
    await setLimit(f, 1);
    f.db.prepare("UPDATE project_active_card_limits SET overage_since=?, overage_cause=? WHERE project_id=?").run(new Date().toISOString(), "external_host_work", f.tracker.id);
    await f.call("updateTaskThreadRole", confirmed(f, picker("lead")(target.id, "thr_target")));
    expect(getLimit(f.db, f.tracker.id).overageCause).toBe("external_host_work");
    expect(audit(f).some((row) => row.outcome === "overage")).toBe(false);
    expect(exceptions(f)).toHaveLength(1);
  });

  it("names only the route in the lead-transfer comment, the exception comment and the audit, for a lead taken from an unavailable incumbent", async () => {
    const f = fixture();
    const busy = f.card("Busy");
    link(f, busy.id, "thr_busy_lead", "idle", "lead");
    const card = withLead(f, "Card", "thr_gone");
    link(f, card.task.id, "thr_next");
    // The host says the incumbent is archived, so the card holds no slot and the limit is full with the other card alone.
    idleHost(f, ["thr_gone"]);
    await setLimit(f, 1);
    await f.call("updateTaskThreadRole", confirmed(f, picker("lead")(card.task.id, "thr_next")));
    expect(roleOf(f, card.task.id, "thr_next")).toBe("lead");
    expect(f.store.tasks.getTaskThreadByThreadId(card.task.id, "thr_gone")).toMatchObject({ role: "lead", historicalLead: true });
    const bodies = history(f, card.task.id);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toContain("(by owner-app route (caller unverified), owner app)");
    expect(bodies[1]).toContain("by owner-app route (caller unverified), owner app.");
    expect(bodies.join("\n")).not.toMatch(/by owner[^-]/);
    // The incumbent's qualification as card work changed with the write, so only the count before it is recorded.
    expect(exceptions(f)).toEqual([expect.objectContaining({ outcome: "admitted", occupancy: null, actor: OVER_LIMIT_ACTOR })]);
  });

  it("does not carry a verified exception of one tracker into the slot origin of the tracker the card moved to", async () => {
    const f = fixture();
    withLead(f, "Held");
    const target = f.card("Target");
    link(f, target.id, "thr_target");
    await setLimit(f, 1);
    const second = f.store.tasks.createProject({ name: "Second", prefix: "SEC", color: "blue" });
    await setLimit(f, 5, second.id);
    // Both trackers have been read once, so the window of the second one opens before the exception.
    await f.call("getActiveCardLimit", { projectId: second.id });
    await f.call("getActiveCardLimit", { projectId: f.tracker.id });
    await f.call("updateTaskThreadRole", confirmed(f, picker("lead")(target.id, "thr_target")));
    expect(exceptions(f)[0]).toMatchObject({ outcome: "admitted", path: OVER_LIMIT_PATH_HOLDER });
    // The card moves within the audit window; its lead keeps its slot, now in a tracker the exception was never about.
    f.db.prepare("UPDATE tasks SET project_id=?, number=999 WHERE id=?").run(second.id, target.id);
    await hostRefresh();
    const moved = (await f.call("getActiveCardLimit", { projectId: second.id })).holders.find((entry: { taskId: string }) => entry.taskId === target.id);
    expect(moved).toMatchObject({ reasons: ["lead"], origin: null });
    expect(moved.overLimitAssignedAt).toBeUndefined();
    const origin = f.db.prepare("SELECT origin_path FROM active_card_holds WHERE project_id=? AND task_id=?").get(second.id, target.id) as { origin_path: string | null };
    expect(origin.origin_path).toBeNull();
  });

  it("keeps a direct start and a delegation refused at the full limit after an exception was recorded", async () => {
    const f = fixture();
    withLead(f, "Held");
    const target = f.card("Target");
    link(f, target.id, "thr_target");
    await setLimit(f, 1);
    await f.call("updateTaskThreadRole", confirmed(f, picker("lead")(target.id, "thr_target")));
    expect(exceptions(f).length).toBeGreaterThan(0);
    const next = f.card("Next", "todo");
    await expect(f.call("startNow", { taskId: next.id, launch: f.viaAgent, actor: "owner" })).rejects.toThrow(new RegExp(`^project_active_card_limit: ${next.key} cannot take a new active-card slot`));
    await expect(f.call("delegate", { taskId: next.id, presetId: f.preset.id })).rejects.toThrow(LIMIT_REFUSAL);
    expect(f.world.spawned).toHaveLength(0);
    expect(f.store.tasks.listTaskThreads(next.id)).toEqual([]);
    expect(audit(f).filter((entry) => entry.taskKey === next.key).map((entry) => entry.outcome)).toEqual(["refused", "refused"]);
  });

  it("leaves the count and the overage cause unverified when a card enters the tracker while the host read is pending", async () => {
    const f = fixture();
    withLead(f, "Held");
    const target = f.card("Target");
    link(f, target.id, "thr_target");
    const second = f.store.tasks.createProject({ name: "Second", prefix: "SEC", color: "blue" });
    // Idle in Work Board's own records; the host will say its session is working.
    const moving = f.store.tasks.createTask({ projectId: second.id, title: "Moving", status: "in_progress" });
    link(f, moving.id, "thr_moving", "idle");
    await setLimit(f, 1);
    await hostRefresh();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    f.harness.sdk.stub("threads.list", (async ({ threadIds }: { threadIds?: string[] }) => {
      entered();
      await gate;
      return (threadIds ?? []).map((id) => makeThreadResponse(id === "thr_moving" ? { id, status: "active", runtime: { displayStatus: "active" } } : { id, status: "idle" } as never));
    }) as never);
    f.harness.sdk.stub("threads.events.list", async () => [] as never);
    f.harness.sdk.stub("threads.interactions.list", async () => [] as never);
    f.harness.sdk.stub("threads.queuedMessages.list", async () => [] as never);
    const pending = f.call("updateTaskThreadRole", confirmed(f, picker("lead")(target.id, "thr_target")));
    await reached;
    // The card joins the tracker after the host read was planned, so the facts do not cover it.
    f.db.prepare("UPDATE tasks SET project_id=?, number=999 WHERE id=?").run(f.tracker.id, moving.id);
    release();
    await pending;
    expect(roleOf(f, target.id, "thr_target")).toBe("lead");
    expect(exceptions(f)).toEqual([expect.objectContaining({ outcome: "admitted", path: OVER_LIMIT_PATH_UNVERIFIED, occupancy: null, cause: expect.stringContaining("1 of 1 slots in use before this write; whether the card holds a slot is not verified") })]);
    expect(getLimit(f.db, f.tracker.id).overageSince).toBeNull();
    expect(audit(f).some((row) => row.outcome === "overage")).toBe(false);
  });

  it("keeps the lowered-cap cause for the sweep when a no-slot exception is recorded between the change and the sweep", async () => {
    const f = fixture();
    withLead(f, "First");
    withLead(f, "Second");
    const third = f.card("Third");
    link(f, third.id, "thr_third");
    await setLimit(f, 2);
    await setLimit(f, 1);
    // The cap is lowered from two to one with two holders; then an idle configured non-lead is assigned above it (audited, no slot).
    await f.call("updateTaskThreadRole", confirmed(f, picker("executor")(third.id, "thr_third")));
    expect(exceptions(f)).toEqual([expect.objectContaining({ outcome: "admitted", path: OVER_LIMIT_PATH_NO_SLOT })]);
    expect(getLimit(f.db, f.tracker.id).overageSince).toBeNull();
    await hostRefresh();
    await sweepActiveLimits(f.bb, f.store);
    expect(getLimit(f.db, f.tracker.id).overageCause).toBe("lowered");
    expect(audit(f).filter((row) => row.outcome === "overage").map((row) => row.cause)).toEqual([expect.stringMatching(/^lowered:/)]);
  });

  describe("the slot origin of a card that took a slot from an exception", () => {
    /** An exception gives the card its lead slot; the menu is not read after it. */
    const setup = async () => {
      const f = fixture();
      withLead(f, "Held");
      const target = f.card("Target");
      link(f, target.id, "thr_target");
      await setLimit(f, 1);
      await f.call("getActiveCardLimit", { projectId: f.tracker.id });
      await f.call("updateTaskThreadRole", confirmed(f, picker("lead")(target.id, "thr_target")));
      expect(exceptions(f)[0]).toMatchObject({ outcome: "admitted", path: OVER_LIMIT_PATH_HOLDER });
      return { f, target };
    };
    const working = (f: F, card: string) => {
      f.db.prepare("UPDATE task_threads SET live_status='working' WHERE thread_id='thr_target'").run();
      f.harness.sdk.stub("threads.list", (async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map((id) => makeThreadResponse(id === "thr_target" ? { id, status: "active", runtime: { displayStatus: "active" } } : { id, status: "idle" } as never))) as never);
      stubTurns(f.harness, { thr_target: { card } });
      f.harness.sdk.stub("threads.interactions.list", async () => [] as never);
      f.harness.sdk.stub("threads.queuedMessages.list", async () => [] as never);
    };

    it("is not shown as the origin of a hold that work took after a pause released the lead's slot between two reads", async () => {
      const { f, target } = await setup();
      await f.call("pauseTask", { taskId: target.id, reason: "example", durationMs: 3_600_000, actor: "owner" });
      working(f, target.id);
      await hostRefresh();
      const entry = await holder(f, target.id);
      expect(entry).toMatchObject({ reasons: ["work"], origin: null });
      // The dated exception stays in history.
      expect(entry.overLimitAssignedAt).toBe(exceptions(f)[0]!.at);
    });

    it("is not shown as the origin when the card released its slot and took it again between two reads", async () => {
      const { f, target } = await setup();
      await f.call("pauseTask", { taskId: target.id, reason: "example", durationMs: 3_600_000, actor: "owner" });
      // The slot was released by the pause; room opens, the card resumes and takes a slot again.
      await setLimit(f, 3);
      await hostRefresh(); // The role change invalidated the earlier attachment sample.
      await f.call("resumeTask", { taskId: target.id, actor: "owner" });
      await hostRefresh();
      const entry = await holder(f, target.id);
      expect(entry.reasons).toContain("lead");
      expect(entry.origin?.path ?? null).not.toBe(OVER_LIMIT_PATH_HOLDER);
      expect(entry.overLimitAssignedAt).toBe(exceptions(f)[0]!.at);
    });

    it("is still shown as the origin while the same hold has run uninterrupted", async () => {
      const { f, target } = await setup();
      await hostRefresh();
      const entry = await holder(f, target.id);
      expect(entry).toMatchObject({ reasons: ["lead"], origin: { path: OVER_LIMIT_PATH_HOLDER } });
    });
  });

  it("rolls back the role, the audit and the overage when the card history cannot be written", async () => {
    const f = fixture();
    withLead(f, "Held");
    const target = f.card("Target");
    link(f, target.id, "thr_target");
    await setLimit(f, 1);
    const before = audit(f).length;
    vi.spyOn(f.store.tasks, "createComment").mockImplementation(() => { throw new Error("history unavailable"); });
    await expect(f.call("updateTaskThreadRole", confirmed(f, picker("lead")(target.id, "thr_target")))).rejects.toThrow(/history unavailable/);
    expect(roleOf(f, target.id, "thr_target")).toBeNull();
    expect(audit(f)).toHaveLength(before);
    expect(getLimit(f.db, f.tracker.id).overageSince).toBeNull();
  });

  it("refuses a confirmation for another tracker, a stale expected role and a plugin caller, and writes nothing", async () => {
    const f = fixture();
    withLead(f, "Held");
    const target = f.card("Target");
    link(f, target.id, "thr_target");
    await setLimit(f, 1);
    const second = f.store.tasks.createProject({ name: "Second", prefix: "SEC", color: "blue" });
    await setLimit(f, 1, second.id);
    const lead = f.store.tasks.createTask({ projectId: second.id, title: "Second held", status: "in_progress" });
    link(f, lead.id, "thr_second_lead", "idle", "lead");
    const input = picker("lead")(target.id, "thr_target");
    const untouched = () => { expect(roleOf(f, target.id, "thr_target")).toBeNull(); expect(exceptions(f)).toEqual([]); expect(history(f, target.id)).toEqual([]); };

    // The card moved after the dialog showed this tracker's count, with both trackers full: the confirmation is for the other tracker.
    f.db.prepare("UPDATE tasks SET project_id=?, number=999 WHERE id=?").run(second.id, target.id);
    await expect(f.call("updateTaskThreadRole", confirmed(f, input, f.tracker.id))).rejects.toThrow(/not in the tracker whose full limit was confirmed/);
    untouched();
    f.db.prepare("UPDATE tasks SET project_id=?, number=1000 WHERE id=?").run(f.tracker.id, target.id);

    await expect(f.call("updateTaskThreadRole", confirmed(f, picker("lead", { role: "planner", historicalLead: false })(target.id, "thr_target")))).rejects.toThrow(/changed since the card was loaded/);
    untouched();
    await expect(f.call("updateTaskThreadRole", confirmed(f, input), { kind: "plugin", pluginId: "other-plugin" })).rejects.toThrow(/refused for a plugin/);
    untouched();
    // The flag is never part of the plain request, and the strict contract refuses anything else.
    await expect(f.call("updateTaskThreadRole", { ...input, overLimitConfirmation: { allowOverLimit: false, projectId: f.tracker.id } })).rejects.toThrow();
    untouched();
  });

  it("is not available to the manager's grant, an agent's role write or a plugin's attach with a role", async () => {
    const f = fixture();
    withLead(f, "Held");
    const target = f.card("Target");
    link(f, target.id, "thr_target");
    await setLimit(f, 1);
    const grant = issueGrant(f.db, MANAGER, f.tracker.id, { kind: "correct", taskId: target.id, threadId: "thr_target", role: "lead", expectedRole: null });
    await expect(f.call("setTaskThreadRole", { taskId: target.id, threadId: "thr_target", role: "lead", authorization: grant.reference })).rejects.toThrow(LIMIT_REFUSAL);
    // The manager route's contract has no confirmation field at all.
    const second = issueGrant(f.db, MANAGER, f.tracker.id, { kind: "correct", taskId: target.id, threadId: "thr_target", role: "lead", expectedRole: null });
    await expect(f.call("setTaskThreadRole", { taskId: target.id, threadId: "thr_target", role: "lead", authorization: second.reference, overLimitConfirmation: { allowOverLimit: true, projectId: f.tracker.id } })).rejects.toThrow();
    expect(() => f.db.transaction(() => writeAgentRole(f.db, target, "thr_target", null, "lead", { store: f.store.tasks, actor: "thr_agent", path: "lead role tool" }))()).toThrow(LIMIT_REFUSAL);
    await expect(f.call("taskThreadsAttach", { taskId: target.id, threadId: "thr_target", role: "lead" }, { kind: "plugin", pluginId: "other-plugin" })).rejects.toThrow();
    expect(roleOf(f, target.id, "thr_target")).toBeNull();
    expect(exceptions(f)).toEqual([]);
    expect(history(f, target.id)).toEqual([]);
  });
});
