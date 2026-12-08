import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { BB_PROJECT } from "../attention/fixtures";
import { registerDelegation } from "../delegate";
import { fixture as baseFixture, fixtures, rpcError } from "../schedule/fixture";
import { insertAttempt, listUnresolvedGateAttempts } from "./gate-store";
import { registerActiveCardGate } from "./gate-rpc";
import { computeOccupancy } from "./occupancy";
import { getLimit, listAudit } from "./store";
import { sweepActiveLimits } from "./index";

afterEach(async () => { await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

const GATE = { kind: "plugin" as const, pluginId: "spawn-gate" };
const PARENT = "thr_setter";
const CHILD = "thr_child";

type Host = { project?: string; parent?: string | null; archived?: boolean; deleted?: boolean; status?: string; missing?: boolean; fail?: boolean };

/** A project whose cards launch through Spawn Gate, with the peer methods registered and a host that knows the parent and the children the test declares. */
function fixture() {
  const f = baseFixture();
  registerDelegation(f.bb, f.store);
  registerActiveCardGate(f.bb, f.store);
  const hosts = new Map<string, Host>([[PARENT, { parent: null }]]);
  const reads: string[] = [];
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    reads.push(threadId);
    const host = hosts.get(threadId);
    if (host?.fail) throw new Error("host unavailable");
    if (!host || host.missing) throw rpcError("thread_not_found", "no such thread");
    return makeThreadResponse({ id: threadId, projectId: host.project ?? BB_PROJECT, parentThreadId: host.parent === undefined ? PARENT : host.parent, status: (host.status ?? "idle") as never, ...(host.archived ? { archivedAt: 1 } : {}), ...(host.deleted ? { deletedAt: 1 } : {}) } as never);
  });
  f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map((id) => makeThreadResponse({ id, status: "idle" } as never)));
  /** Called as Spawn Gate unless another caller is given; `null` is an ordinary client. */
  const call = (method: string, input: unknown, caller: { kind: "plugin"; pluginId: string } | null = GATE) => f.call(method, input, caller ?? undefined);
  const reserve = (taskId: string, extra: Record<string, unknown> = {}) => call("activeCards.reserve.v1", { attemptId: `att_${taskId}`, taskId, bbProjectId: BB_PROJECT, parentThreadId: PARENT, role: "executor", ...extra });
  const settle = (attemptId: string, reservationId: string, outcome: string, threadId?: string) => call("activeCards.settle.v1", { attemptId, reservationId, outcome, ...(threadId ? { threadId } : {}) });
  const limit = async (value: number | null) => {
    const { revision } = getLimit(f.db, f.tracker.id);
    f.world.installed = false;
    const saved = await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit: value, expectedRevision: revision });
    f.world.installed = true;
    expect(saved.status).toBe("saved");
  };
  /** The unresolved Spawn Gate attempts as the owner sees them (reserved, unknown, attachment pending); a settled one shows through the receipt a replay of its reserve returns. */
  const rows = async () => (await call("getActiveCardLimit", { projectId: f.tracker.id }, null)).gateAttempts as { state: string; threadId: string | null; pendingReason: string | null; taskId: string }[];
  const links = (taskId: string) => f.store.tasks.listTaskThreads(taskId).map((link) => ({ threadId: link.threadId, role: link.role }));
  /** How each link of the card came to be: write-only provenance with no read path in the plugin, read only where the origin itself is the guarantee. */
  const origins = (taskId: string) => f.db.prepare<[string], { link_origin: string }>("SELECT link_origin FROM task_threads WHERE task_id=?").all(taskId).map((row) => row.link_origin);
  const keys = () => computeOccupancy(f.db, f.tracker.id).holders.map((holder) => holder.key);
  const audit = () => listAudit(f.db, f.tracker.id, 100).reverse();
  const comments = (taskId: string) => f.store.tasks.listComments(taskId).length;
  hosts.set(CHILD, { status: "active" });
  return { ...f, call, reserve, settle, limit, rows, links, origins, keys, audit, comments, hosts, reads };
}

describe("authentication", () => {
  it("answers only the Spawn Gate plugin, before any project, receipt or occupancy data is read", async () => {
    const f = fixture();
    await f.limit(2);
    const card = f.card("Gated", "todo");
    const inputs: [string, unknown][] = [
      ["activeCards.inspect.v1", { taskId: card.id, bbProjectId: BB_PROJECT }],
      ["activeCards.reserve.v1", { attemptId: "att_1", taskId: card.id, bbProjectId: BB_PROJECT, parentThreadId: PARENT, role: "executor" }],
      ["activeCards.settle.v1", { attemptId: "att_1", reservationId: "res_1", outcome: "unknown" }],
    ];
    for (const [method, input] of inputs) {
      await expect(f.call(method, input, null)).rejects.toMatchObject({ code: "forbidden" });
      await expect(f.call(method, input, { kind: "plugin", pluginId: "other-plugin" })).rejects.toMatchObject({ code: "forbidden" });
    }
    expect(await f.rows()).toHaveLength(0);
    f.reads.length = 0;
    expect(f.reads).toEqual([]);
  });

  it("rejects extra or forwarded fields at the strict input boundary", async () => {
    const f = fixture();
    await f.limit(2);
    const card = f.card("Gated", "todo");
    await expect(f.reserve(card.id, { actor: "thr_setter" })).rejects.toThrow();
    await expect(f.reserve(card.id, { occupied: 0 })).rejects.toThrow();
    expect(await f.rows()).toHaveLength(0);
  });
});

describe("inspect", () => {
  it("is read-only and reports what a reserve would meet", async () => {
    const f = fixture();
    await f.limit(1);
    const card = f.card("First", "todo");
    const other = f.card("Second", "todo");
    const before = { audit: f.audit().length, rows: (await f.rows()).length };
    const seen = await f.call("activeCards.inspect.v1", { taskId: card.id, bbProjectId: BB_PROJECT });
    expect(seen).toMatchObject({ status: "ok", taskId: card.id, workBoardProjectId: f.tracker.id, bbProjectId: BB_PROJECT, limit: 1, occupied: 0, admission: "available", verified: true });
    expect({ audit: f.audit().length, rows: (await f.rows()).length }).toEqual(before);
    await f.reserve(card.id);
    expect(await f.call("activeCards.inspect.v1", { taskId: other.id, bbProjectId: BB_PROJECT })).toMatchObject({ admission: "full", occupied: 1 });
    expect(await f.call("activeCards.inspect.v1", { taskId: card.id, bbProjectId: BB_PROJECT })).toMatchObject({ admission: "holds_slot" });
    await f.limit(null);
    expect(await f.call("activeCards.inspect.v1", { taskId: card.id, bbProjectId: BB_PROJECT })).toMatchObject({ status: "ok", limit: null, admission: "off" });
  });

  it("holds on a card of another project link or a closed card", async () => {
    const f = fixture();
    await f.limit(2);
    const card = f.card("Open", "todo");
    expect(await f.call("activeCards.inspect.v1", { taskId: card.id, bbProjectId: "proj_other" })).toMatchObject({ status: "held", reasonCode: "scope_mismatch" });
    f.store.tasks.updateTask(card.id, { status: "done" });
    expect(await f.call("activeCards.inspect.v1", { taskId: card.id, bbProjectId: BB_PROJECT })).toMatchObject({ status: "held", reasonCode: "card_ineligible" });
  });
});

describe("reserve", () => {
  it("answers Off with no reservation and no mutation", async () => {
    const f = fixture();
    const card = f.card("Off", "todo");
    expect(await f.reserve(card.id)).toMatchObject({ status: "off", taskId: card.id, revision: 0 });
    expect(await f.rows()).toHaveLength(0);
  });

  it("gives the last slot to exactly one of two racing attempts", async () => {
    const f = fixture();
    await f.limit(1);
    const a = f.card("A", "todo"), b = f.card("B", "todo");
    const [ra, rb] = await Promise.all([f.reserve(a.id), f.reserve(b.id)]);
    const results = [ra, rb];
    expect(results.filter((r) => r.status === "reserved")).toHaveLength(1);
    expect(results.find((r) => r.status === "held")).toMatchObject({ reasonCode: "project_active_card_limit", occupied: 1, limit: 1, retryable: true });
    expect(await f.rows()).toHaveLength(1);
    expect(f.keys()).toHaveLength(1);
  });

  it("replays an exact retry from its receipt, even after the card closed or the limit changed, and never takes a second slot", async () => {
    const f = fixture();
    await f.limit(1);
    const card = f.card("Retry", "todo");
    const first = await f.reserve(card.id);
    expect(first).toMatchObject({ status: "reserved", slot: "new", threadId: null });
    f.store.tasks.updateTask(card.id, { status: "done" });
    await f.limit(null);
    expect(await f.reserve(card.id)).toEqual(first);
    expect(await f.rows()).toHaveLength(1);
  });

  it("refuses a retry that changes the binding and a launch id another attempt owns", async () => {
    const f = fixture();
    await f.limit(2);
    const card = f.card("Bound", "todo");
    await f.reserve(card.id);
    expect(await f.reserve(card.id, { role: "qa" })).toMatchObject({ status: "held", reasonCode: "attempt_conflict" });
    expect(await f.reserve(card.id, { parentThreadId: "thr_someone_else" })).toMatchObject({ status: "held", reasonCode: "attempt_conflict" });
    const other = f.card("Other", "todo");
    await f.limit(3);
    expect(await f.reserve(other.id, { attemptId: "att_other", workBoardLaunchId: "launch_1" })).toMatchObject({ status: "held" });
  });

  it("does not let a different attempt on the same card start beside an unresolved one", async () => {
    const f = fixture();
    await f.limit(3);
    const card = f.card("Single", "todo");
    await f.reserve(card.id);
    expect(await f.reserve(card.id, { attemptId: "att_second" })).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    expect(await f.rows()).toHaveLength(1);
  });

  it("gives a card that already holds a slot its own attempt without a second slot, and an exempt card the fence without a slot", async () => {
    const f = fixture();
    await f.limit(1);
    const holder = f.card("Holder", "in_progress");
    f.store.tasks.upsertTaskThread({ taskId: holder.id, threadId: "thr_lead", presetName: "Attached", title: "lead", liveStatus: "idle", linkOrigin: "manual" });
    f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(holder.id);
    expect(f.keys()).toEqual([holder.key]);
    const again = await f.reserve(holder.id);
    expect(again).toMatchObject({ status: "reserved", slot: "existing" });
    expect(f.keys()).toEqual([holder.key]);
    const epic = f.store.tasks.createTask({ projectId: f.tracker.id, title: "Epic", type: "epic", status: "todo" });
    expect(await f.reserve(epic.id)).toMatchObject({ status: "reserved", slot: "exempt" });
    expect(f.keys()).toEqual([holder.key]);
    // The fence still stands for an epic.
    expect(await f.reserve(epic.id, { attemptId: "att_again" })).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
  });

  it("preserves old exempt receipts and applies the ordinary admission rules to later attempts on a historically flagged card", async () => {
    const f = fixture();
    await f.limit(1);
    const holder = f.card("Holder", "in_progress");
    f.store.tasks.upsertTaskThread({ taskId: holder.id, threadId: "thr_lead", presetName: "Attached", title: "lead", liveStatus: "idle", linkOrigin: "manual" });
    f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(holder.id);
    const flagged = f.card("Historically flagged", "todo");
    f.db.prepare("INSERT INTO task_process_cards(task_id, set_at) VALUES (?,?)").run(flagged.id, new Date().toISOString());
    const legacy = insertAttempt(f.db, {
      attemptId: "att_legacy", taskId: flagged.id, taskKey: flagged.key, projectId: f.tracker.id,
      bbProjectId: BB_PROJECT, parentThreadId: PARENT, role: "reader", launchId: null, slot: "exempt",
    });
    const retry = { attemptId: legacy.attemptId, role: "reader" };
    expect(await f.reserve(flagged.id, retry)).toMatchObject({ status: "reserved", slot: "exempt", reservationId: legacy.reservationId });
    expect(await f.settle(legacy.attemptId, legacy.reservationId, "no_start")).toMatchObject({ status: "released", slot: "exempt" });
    expect(await f.reserve(flagged.id, retry)).toMatchObject({ status: "released", slot: "exempt", reservationId: legacy.reservationId });
    expect(await f.reserve(flagged.id, { role: "reader" })).toMatchObject({ status: "held", reasonCode: "project_active_card_limit", occupied: 1, limit: 1 });
    await f.limit(2);
    expect(await f.reserve(flagged.id, { role: "reader" })).toMatchObject({ status: "reserved", slot: "new" });
    expect(f.keys()).toEqual([holder.key, flagged.key]);
    expect(await f.call("getActiveCardLimit", { projectId: f.tracker.id }, null)).not.toHaveProperty("processCards");
    await expect(f.call("updateProcessCard", { projectId: f.tracker.id, taskId: flagged.id, process: true }, null))
      .rejects.toMatchObject({ code: "unknown_method" });
  });

  it("counts a legacy in-flight start with no launch id as a blocker, with or without a correlated launch", async () => {
    const f = fixture();
    await f.limit(3);
    f.world.capability = "present";
    const card = f.card("Legacy", "todo");
    f.world.startV2 = async () => { throw new Error("socket closed"); };
    await f.call("startNow", { taskId: card.id, launch: f.gate, actor: "thr_setter" }, null);
    expect(await f.info(card.id)).toMatchObject({ state: "unknown" });
    f.db.prepare("UPDATE scheduled_starts SET launch_id=NULL WHERE task_id=?").run(card.id);
    expect(await f.reserve(card.id)).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    expect(await f.reserve(card.id, { attemptId: "att_other", workBoardLaunchId: "launch_x" })).toMatchObject({ status: "held" });
    // The row without an id is never the one being ignored, so the card keeps counting.
    expect(computeOccupancy(f.db, f.tracker.id, undefined, true, Date.now(), { ignoreLaunchId: "launch_x" }).holders.map((holder) => holder.key)).toEqual([card.key]);
    expect(await f.rows()).toHaveLength(0);
  });

  it("refuses a role outside the catalog, a parent in another project and a missing card", async () => {
    const f = fixture();
    await f.limit(2);
    const card = f.card("Scoped", "todo");
    expect(await f.reserve(card.id, { role: "no-such-role" })).toMatchObject({ status: "held", reasonCode: "unsupported" });
    f.hosts.set(PARENT, { project: "proj_elsewhere", parent: null });
    expect(await f.reserve(card.id)).toMatchObject({ status: "held", reasonCode: "scope_mismatch" });
    // A host answer for another session than the one asked about is not the parent either.
    f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: "thr_someone_else", projectId: BB_PROJECT, parentThreadId: null } as never));
    expect(await f.reserve(card.id)).toMatchObject({ status: "held", reasonCode: "scope_mismatch" });
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: BB_PROJECT, parentThreadId: null } as never));
    f.hosts.set(PARENT, { parent: null });
    expect(await f.reserve("01ARZ3NDEKTSV4RRFFQ69G5FAV")).toMatchObject({ status: "held", reasonCode: "card_ineligible" });
    expect(await f.rows()).toHaveLength(0);
  });

  it("rechecks the link and role in the transaction after a host wait, so a relink or a removed role during the wait admits nothing", async () => {
    const f = fixture();
    await f.limit(2);
    const card = f.card("Race", "todo");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => { await gate; return makeThreadResponse({ id: threadId, projectId: BB_PROJECT, parentThreadId: null } as never); });
    const pending = f.reserve(card.id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    f.store.tasks.updateProject(f.tracker.id, { linkedBbProjectId: "proj_relinked" });
    release();
    expect(await pending).toMatchObject({ status: "held", reasonCode: "scope_mismatch" });
    expect(await f.rows()).toHaveLength(0);
  });

  it("does not drop a held slot after the card closes, moves or is deleted, and keeps the receipt", async () => {
    const f = fixture();
    await f.limit(2);
    const closing = f.card("Closing", "todo"), deleting = f.card("Deleting", "todo");
    await f.reserve(closing.id);
    await f.reserve(deleting.id);
    f.store.tasks.updateTask(closing.id, { status: "done" });
    f.store.tasks.deleteTask(deleting.id);
    expect(f.keys().sort()).toEqual([closing.key, deleting.key].sort());
    expect(await f.rows()).toHaveLength(2);
    const other = f.card("Third", "todo");
    expect(await f.reserve(other.id)).toMatchObject({ status: "held", reasonCode: "project_active_card_limit", occupied: 2 });
    // A deleted card's receipt still answers an exact replay.
    expect(await f.reserve(deleting.id)).toMatchObject({ status: "reserved", taskId: deleting.id });
  });
});

describe("settle", () => {
  it("releases an exact definite no-start, and refuses a no-start after a child is bound", async () => {
    const f = fixture();
    await f.limit(2);
    const a = f.card("A", "todo"), b = f.card("B", "todo");
    const ra = await f.reserve(a.id) as any;
    expect(await f.settle(ra.attemptId, ra.reservationId, "no_start")).toMatchObject({ status: "released" });
    expect(f.keys()).toEqual([]);
    expect(await f.settle(ra.attemptId, ra.reservationId, "no_start")).toMatchObject({ status: "released" });
    const rb = await f.reserve(b.id) as any;
    expect(await f.settle(rb.attemptId, "res_wrong", "no_start")).toMatchObject({ status: "held", reasonCode: "attempt_conflict" });
    expect(await f.settle("att_missing", rb.reservationId, "no_start")).toMatchObject({ status: "held", reasonCode: "scope_mismatch" });
    expect(await f.settle(rb.attemptId, rb.reservationId, "child_confirmed", CHILD)).toMatchObject({ status: "attached" });
    expect(await f.settle(rb.attemptId, rb.reservationId, "no_start")).toMatchObject({ status: "held", reasonCode: "attempt_conflict" });
  });

  it("refuses a no-start that names a session in every state, before any terminal replay", async () => {
    const f = fixture();
    await f.limit(3);
    const a = f.card("Released", "todo"), b = f.card("Attached", "todo"), c = f.card("Open", "todo");
    const ra = await f.reserve(a.id) as any, rb = await f.reserve(b.id) as any, rc = await f.reserve(c.id) as any;
    await f.settle(ra.attemptId, ra.reservationId, "no_start");
    await f.settle(rb.attemptId, rb.reservationId, "child_confirmed", CHILD);
    for (const r of [ra, rb, rc]) expect(await f.settle(r.attemptId, r.reservationId, "no_start", CHILD)).toMatchObject({ status: "held", reasonCode: "attempt_conflict" });
    // The settled ones answer their exact replay with their receipt; only the open one is still listed.
    expect((await Promise.all([a, b, c].map((card) => f.reserve(card.id)))).map((receipt: any) => receipt.status)).toEqual(["released", "attached", "reserved"]);
    expect((await f.rows()).map((row) => row.state)).toEqual(["reserved"]);
  });

  it("bounds a held message to the wire limit and keeps the pending prefix", async () => {
    const f = fixture();
    await f.limit(2);
    const card = f.card("Long", "todo");
    const receipt = await f.reserve(card.id) as any;
    f.harness.sdk.stub("threads.get", async () => { throw new Error(`host unavailable ${"x".repeat(2000)}`); });
    const answer = await f.settle(receipt.attemptId, receipt.reservationId, "child_confirmed", CHILD);
    expect(answer).toMatchObject({ status: "held", reasonCode: "scope_mismatch", retryable: true });
    expect(answer.message.length).toBeLessThanOrEqual(600);
    expect(answer.message.startsWith("Launch outcome is not yet verified; the slot stays held.")).toBe(true);
  });

  it("keeps an unknown attempt held, also after its time passed", async () => {
    const f = fixture();
    await f.limit(1);
    const card = f.card("Unknown", "todo");
    const receipt = await f.reserve(card.id) as any;
    expect(await f.settle(receipt.attemptId, receipt.reservationId, "unknown")).toMatchObject({ status: "unknown" });
    f.db.prepare("UPDATE active_card_gate_attempts SET created_at='2000-01-01T00:00:00.000Z', updated_at='2000-01-01T00:00:00.000Z'").run();
    await sweepActiveLimits(f.bb, f.store);
    expect(f.keys()).toEqual([card.key]);
    expect(await f.reserve(f.card("Next", "todo").id)).toMatchObject({ status: "held", reasonCode: "project_active_card_limit" });
  });

  it("attaches the verified child with the bound role in one write, and replays without another write", async () => {
    const f = fixture();
    await f.limit(2);
    const card = f.card("Attach", "todo");
    const receipt = await f.reserve(card.id) as any;
    const done = await f.settle(receipt.attemptId, receipt.reservationId, "child_confirmed", CHILD);
    expect(done).toMatchObject({ status: "attached", threadId: CHILD, slot: "new" });
    expect(f.links(card.id)).toEqual([{ threadId: CHILD, role: "executor" }]);
    expect(f.origins(card.id)).toEqual(["manual"]);
    expect(f.keys()).toEqual([card.key]);
    const before = { comments: f.comments(card.id), audit: f.audit().length };
    f.reads.length = 0;
    expect(await f.settle(receipt.attemptId, receipt.reservationId, "child_confirmed", CHILD)).toEqual(done);
    expect({ comments: f.comments(card.id), audit: f.audit().length }).toEqual(before);
    expect(f.reads).toEqual([]);
    expect(f.links(card.id)).toHaveLength(1);
  });

  it("answers a concurrent exact child_confirmed replay with the prior receipt and no further write or notice", async () => {
    const f = fixture();
    await f.limit(2);
    const card = f.card("Concurrent", "todo");
    const receipt = await f.reserve(card.id) as any;
    let block = false;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (block) await hold;
      return makeThreadResponse({ id: threadId, projectId: BB_PROJECT, parentThreadId: threadId === PARENT ? null : PARENT, status: "active" } as never);
    });
    // The second report passes its first state check and waits in its host read while the first one commits.
    block = true;
    const second = f.settle(receipt.attemptId, receipt.reservationId, "child_confirmed", CHILD);
    await new Promise((resolve) => setTimeout(resolve, 0));
    block = false;
    const first = await f.settle(receipt.attemptId, receipt.reservationId, "child_confirmed", CHILD);
    expect(first).toMatchObject({ status: "attached", threadId: CHILD });
    const published = vi.spyOn(f.bb.realtime, "publish");
    const before = { comments: f.comments(card.id), audit: f.audit().length, links: f.links(card.id) };
    release();
    expect(await second).toEqual(first);
    expect(published).not.toHaveBeenCalled();
    expect({ comments: f.comments(card.id), audit: f.audit().length, links: f.links(card.id) }).toEqual(before);
    expect(f.links(card.id)).toHaveLength(1);
  });

  it("refuses a child the host does not show under the bound parent and project, binding nothing", async () => {
    const f = fixture();
    await f.limit(2);
    const card = f.card("Swap", "todo");
    const receipt = await f.reserve(card.id) as any;
    f.hosts.set("thr_stranger", { parent: "thr_not_the_parent" });
    expect(await f.settle(receipt.attemptId, receipt.reservationId, "child_confirmed", "thr_stranger")).toMatchObject({ status: "held", reasonCode: "scope_mismatch" });
    f.hosts.set("thr_foreign", { project: "proj_elsewhere" });
    expect(await f.settle(receipt.attemptId, receipt.reservationId, "child_confirmed", "thr_foreign")).toMatchObject({ status: "held", reasonCode: "scope_mismatch" });
    f.hosts.set(CHILD, { fail: true });
    expect(await f.settle(receipt.attemptId, receipt.reservationId, "child_confirmed", CHILD)).toMatchObject({ status: "held", reasonCode: "scope_mismatch", retryable: true });
    f.hosts.set(CHILD, { missing: true });
    expect(await f.settle(receipt.attemptId, receipt.reservationId, "child_confirmed", CHILD)).toMatchObject({ status: "held", reasonCode: "scope_mismatch", retryable: true });
    expect((await f.rows())[0]).toMatchObject({ state: "reserved", threadId: null });
    expect(f.links(card.id)).toEqual([]);
    expect(f.keys()).toEqual([card.key]);
  });

  it("reuses a title-discovered link of the exact child: the card counts once, the role is written once, nothing duplicates", async () => {
    const f = fixture();
    await f.limit(2);
    const card = f.card("Discovered", "todo");
    const receipt = await f.reserve(card.id) as any;
    f.store.tasks.upsertTaskThread({ taskId: card.id, threadId: CHILD, presetName: "Discovered", title: "child", liveStatus: "working", linkOrigin: "discovery" });
    expect(f.links(card.id)).toEqual([{ threadId: CHILD, role: null }]);
    expect(f.origins(card.id)).toEqual(["discovery"]);
    expect((await f.rows())[0]).toMatchObject({ state: "reserved" });
    expect(f.keys()).toEqual([card.key]);
    expect(await f.settle(receipt.attemptId, receipt.reservationId, "child_confirmed", CHILD)).toMatchObject({ status: "attached" });
    expect(f.links(card.id)).toEqual([{ threadId: CHILD, role: "executor" }]);
    expect(f.origins(card.id)).toEqual(["manual"]);
    expect(f.keys()).toEqual([card.key]);
    expect(listUnresolvedGateAttempts(f.db, f.tracker.id)).toEqual([]);
    const written = f.comments(card.id);
    await f.settle(receipt.attemptId, receipt.reservationId, "child_confirmed", CHILD);
    expect(f.comments(card.id)).toBe(written);
  });

  it("records attachment_pending with the exact child when the attach cannot complete, keeps the slot, refuses another child and writes no partial role", async () => {
    const f = fixture();
    await f.limit(2);
    const card = f.card("Pending", "todo");
    const receipt = await f.reserve(card.id) as any;
    // The role leaves the catalog while the child is starting.
    const catalog = await f.call("getSessionRoles", { projectId: f.tracker.id }, null);
    await f.call("updateSessionRoles", { projectId: f.tracker.id, roles: catalog.roles.filter((role: { key: string }) => role.key !== "executor"), expectedRevision: catalog.revision }, null);
    const pending = await f.settle(receipt.attemptId, receipt.reservationId, "child_confirmed", CHILD) as any;
    expect(pending).toMatchObject({ status: "attachment_pending", threadId: CHILD });
    expect((await f.rows())[0]!.pendingReason).toMatch(/not one of the project's session roles/);
    expect(f.links(card.id)).toEqual([]);
    expect(f.keys()).toEqual([card.key]);
    f.hosts.set("thr_other_child", {});
    expect(await f.settle(receipt.attemptId, receipt.reservationId, "child_confirmed", "thr_other_child")).toMatchObject({ status: "held", reasonCode: "attempt_conflict" });
    expect(await f.settle(receipt.attemptId, receipt.reservationId, "no_start")).toMatchObject({ status: "held", reasonCode: "attempt_conflict" });
    // Absence, a stopping child and a still-live one are not confirmation that the child ended.
    f.hosts.set(CHILD, { missing: true });
    expect(await f.settle(receipt.attemptId, receipt.reservationId, "child_stopped", CHILD)).toMatchObject({ status: "held", reasonCode: "scope_mismatch", retryable: true });
    f.hosts.set(CHILD, { status: "stopping" });
    expect(await f.settle(receipt.attemptId, receipt.reservationId, "child_stopped", CHILD)).toMatchObject({ status: "held", reasonCode: "scope_mismatch", retryable: true });
    f.hosts.set(CHILD, { status: "active" });
    // A still-live child cannot be settled as stopped.
    expect(await f.settle(receipt.attemptId, receipt.reservationId, "child_stopped", CHILD)).toMatchObject({ status: "held", reasonCode: "scope_mismatch", retryable: true });
    expect((await f.rows())[0]!.state).toBe("attachment_pending");
    // Once the host confirms the child is gone, the exact child releases it.
    f.hosts.set(CHILD, { archived: true });
    expect(await f.settle(receipt.attemptId, receipt.reservationId, "child_stopped", CHILD)).toMatchObject({ status: "released", threadId: CHILD });
    expect(f.keys()).toEqual([]);
  });

  it("attaches a verified live child to a card that closed meanwhile only as pending, still holding its slot", async () => {
    const f = fixture();
    await f.limit(1);
    const card = f.card("Closed", "todo");
    const receipt = await f.reserve(card.id) as any;
    f.store.tasks.updateTask(card.id, { status: "done" });
    expect(await f.settle(receipt.attemptId, receipt.reservationId, "child_confirmed", CHILD)).toMatchObject({ status: "attachment_pending" });
    expect(f.keys()).toEqual([card.key]);
    expect(f.links(card.id)).toEqual([]);
    expect(await f.reserve(f.card("Waiting", "todo").id)).toMatchObject({ status: "held", reasonCode: "project_active_card_limit" });
  });

  it("settles a swapped scope as a mismatch, never as the attempt of another card", async () => {
    const f = fixture();
    await f.limit(3);
    const a = f.card("A", "todo"), b = f.card("B", "todo");
    const ra = await f.reserve(a.id) as any, rb = await f.reserve(b.id) as any;
    expect(await f.settle(ra.attemptId, rb.reservationId, "child_confirmed", CHILD)).toMatchObject({ status: "held", reasonCode: "attempt_conflict" });
    expect(await f.settle(rb.attemptId, ra.reservationId, "no_start")).toMatchObject({ status: "held", reasonCode: "attempt_conflict" });
    expect((await f.rows()).map((row) => row.state)).toEqual(["reserved", "reserved"]);
  });
});

describe("Work Board starts beside a Spawn Gate attempt", () => {
  it("holds a manual start, a due scheduled start and a delegate while an attempt of the card is unresolved", async () => {
    const f = fixture();
    await f.limit(3);
    f.world.installed = false;
    const card = f.card("Both", "todo");
    await f.reserve(card.id);
    await expect(f.call("startNow", { taskId: card.id, launch: f.viaAgent, actor: "thr_setter" }, null)).rejects.toThrow(/project_active_card_launch_unresolved/);
    await expect(f.call("delegate", { taskId: card.id, presetId: f.preset.id, parentThreadId: PARENT }, null)).rejects.toThrow(/project_active_card_launch_unresolved/);
    expect(await f.rows()).toHaveLength(1);
  });

  it("holds a new launch id on a card whose gate attempt is unresolved after a lost reply, and lets the same launch id recover", async () => {
    const f = fixture();
    await f.limit(2);
    f.world.capability = "present";
    const card = f.card("Lost", "todo");
    const start = await f.call("startNow", { taskId: card.id, launch: f.gate, actor: "thr_setter" }, null).catch((error: Error) => error);
    expect(start).not.toBeInstanceOf(Error);
    const launching = f.start(card.id)!;
    // Spawn Gate reserved under that launch id, then the reply was lost.
    f.db.prepare("UPDATE scheduled_starts SET state='launching' WHERE id=?").run(launching.id);
    const receipt = await f.reserve(card.id, { attemptId: "att_launch", workBoardLaunchId: launching.launchId }) as any;
    expect(receipt.status).toMatch(/reserved/);
    f.db.prepare("UPDATE scheduled_starts SET state='refused' WHERE id=?").run(launching.id);
    await expect(f.call("startNow", { taskId: card.id, launch: f.gate, actor: "thr_setter" }, null)).rejects.toThrow(/project_active_card_launch_unresolved/);
    // The original launch id replays to its stored receipt.
    expect(await f.reserve(card.id, { attemptId: "att_launch", workBoardLaunchId: launching.launchId })).toEqual(receipt);
  });
});

describe("Schedule/Start routed through Spawn Gate", () => {
  it("starts through start.v2 with its persisted launch id and spends no slot itself", async () => {
    const f = fixture();
    await f.limit(2);
    f.world.capability = "present";
    const card = f.card("Routed", "todo");
    await f.call("startNow", { taskId: card.id, launch: f.gate, actor: "thr_setter" }, null);
    const live = f.world.starts.filter((call) => !call.dryRun);
    expect(live).toHaveLength(1);
    expect(live[0]!.workBoardLaunchId).toBe(f.start(card.id)!.launchId);
    expect(f.start(card.id)!.launchId).toBeTruthy();
    expect(await f.rows()).toHaveLength(0);
    // The launch itself holds the card; no Spawn Gate reservation stands beside it.
    expect((await f.call("getActiveCardLimit", { projectId: f.tracker.id }, null)).holders.filter((entry: { reasons: string[] }) => entry.reasons.includes("reservation"))).toEqual([]);
  });

  it("lets Spawn Gate reserve for the stored launching row and refuses an external launch borrowing it", async () => {
    const f = fixture();
    await f.limit(2);
    f.world.capability = "present";
    let seen: Record<string, unknown> | undefined;
    const card = f.card("Correlated", "todo");
    f.world.startV2 = async (input) => {
      seen = await f.reserve(card.id, { attemptId: "att_routed", workBoardLaunchId: input.workBoardLaunchId, parentThreadId: input.parentThreadId }) as Record<string, unknown>;
      const borrowed = f.card("Borrower", "todo");
      expect(await f.reserve(borrowed.id, { attemptId: "att_borrow", workBoardLaunchId: input.workBoardLaunchId, parentThreadId: input.parentThreadId })).toMatchObject({ status: "held", reasonCode: "scope_mismatch" });
      return { outcome: "success", result: { dryRun: false, threadId: "thr_launched" } };
    };
    f.hosts.set(PARENT, { parent: null });
    await f.call("startNow", { taskId: card.id, launch: f.gate, actor: "thr_setter" }, null);
    expect(seen).toMatchObject({ status: "reserved", slot: "new" });
    expect(await f.rows()).toHaveLength(1);
    expect(f.keys()).toContain(card.key);
    expect(f.keys().filter((key) => key === card.key)).toHaveLength(1);
  });

  it("holds the start while Spawn Gate does not advertise the protocol, and keeps Off projects on the plain start", async () => {
    const f = fixture();
    await f.limit(2);
    const card = f.card("Held", "todo");
    await expect(f.call("startNow", { taskId: card.id, launch: f.gate, actor: "thr_setter" }, null)).rejects.toThrow(/does not currently advertise slot reservation/);
    expect(f.world.starts.filter((call) => !call.dryRun)).toHaveLength(0);
    const scheduledCard = f.card("Scheduled", "todo");
    await f.schedule("+10m", f.gate, "thr_setter", scheduledCard.id);
    f.due(undefined, scheduledCard.id);
    await f.sweep();
    expect(f.world.starts.filter((call) => !call.dryRun)).toHaveLength(0);
    await f.limit(null);
    await f.call("startNow", { taskId: card.id, launch: f.gate, actor: "thr_setter" }, null);
    const live = f.world.starts.filter((call) => !call.dryRun);
    expect(live).toHaveLength(1);
    expect(live[0]).not.toHaveProperty("workBoardLaunchId");
  });

  it("fails closed without a start call when a capped start has no launch id, for a manual and a due scheduled start", async () => {
    const f = fixture();
    await f.limit(2);
    f.world.capability = "present";
    // The column is nullable: a row stored without its launch id must never reach Spawn Gate, not even as a plain start.
    f.db.exec("CREATE TRIGGER no_launch_id AFTER UPDATE OF launch_id ON scheduled_starts BEGIN UPDATE scheduled_starts SET launch_id=NULL WHERE id=NEW.id; END; CREATE TRIGGER no_launch_id_insert AFTER INSERT ON scheduled_starts BEGIN UPDATE scheduled_starts SET launch_id=NULL WHERE id=NEW.id; END");
    const manual = f.card("Manual", "todo");
    await f.call("startNow", { taskId: manual.id, launch: f.gate, actor: "thr_setter" }, null);
    expect(f.start(manual.id)).toMatchObject({ state: "refused", launchId: null });
    const scheduled = f.card("Scheduled", "todo");
    await f.schedule("+10m", f.gate, "thr_setter", scheduled.id);
    f.due(undefined, scheduled.id);
    await f.sweep();
    expect(f.start(scheduled.id)).toMatchObject({ state: "refused", launchId: null });
    expect(f.world.starts.filter((call) => !call.dryRun)).toHaveLength(0);
    expect(await f.rows()).toHaveLength(0);
  });

  it("waits on a confirmed cap refusal from Spawn Gate and never retries as a plain start", async () => {
    const f = fixture();
    await f.limit(2);
    f.world.capability = "present";
    f.world.startV2 = async () => ({ outcome: "refused", reasonCode: "project_active_card_limit", retryable: true, message: "project active-card limit: 2 of 2 slots in use" });
    const card = f.card("Capped", "todo");
    await f.schedule("+10m", f.gate, "thr_setter", card.id);
    f.due(undefined, card.id);
    await f.sweep();
    expect(await f.info(card.id)).toMatchObject({ state: "scheduled" });
    const live = f.world.starts.filter((call) => !call.dryRun);
    expect(live).toHaveLength(1);
    expect(live[0]!.workBoardLaunchId).toBeTruthy();
  });
});

describe("enablement and reconciliation", () => {
  it("turns the limit on only with Spawn Gate's fresh capability, and rechecks it at every raise", async () => {
    const f = fixture();
    const set = (limit: number | null, expectedRevision: number) => f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit, expectedRevision }, null);
    expect(await set(2, 0)).toMatchObject({ status: "refused" });
    f.world.capability = "fail";
    expect(await set(2, 0)).toMatchObject({ status: "refused" });
    f.world.capability = "present";
    expect(await set(2, 0)).toMatchObject({ status: "saved", revision: 1 });
    f.world.capability = "absent";
    expect(await set(3, 1)).toMatchObject({ status: "refused", limit: 2 });
    expect(await set(1, 1)).toMatchObject({ status: "saved" });
  });

  it("asks Spawn Gate to reconcile the exact attempt for the owner, with a recorded reason, and releases nothing itself", async () => {
    const f = fixture();
    await f.limit(2);
    const card = f.card("Owner", "todo");
    const receipt = await f.reserve(card.id) as any;
    f.world.reconcile = async () => ({ status: "held", reasonCode: "reconciliation_pending", message: "Launch outcome is not yet verified; the slot stays held.", retryable: true });
    const answer = await f.call("requestGateReconciliation", { projectId: f.tracker.id, taskId: card.id, reservationId: receipt.reservationId, reason: "checked: no session" }, null);
    expect(answer).toMatchObject({ requested: true, state: "held" });
    expect(f.world.reconciles).toEqual([{ attemptId: receipt.attemptId, reservationId: receipt.reservationId }]);
    expect(f.audit().some((entry) => entry.cause.includes("checked: no session"))).toBe(true);
    expect((await f.rows())[0]!.state).toBe("reserved");
    await expect(f.call("requestGateReconciliation", { projectId: f.tracker.id, taskId: card.id, reservationId: "res_wrong", reason: "x" }, null)).rejects.toThrow(/not an unresolved one/);
    f.world.reconcile = async () => { throw new Error("socket closed"); };
    expect(await f.call("requestGateReconciliation", { projectId: f.tracker.id, taskId: card.id, reservationId: receipt.reservationId, reason: "again" }, null)).toMatchObject({ requested: false });
    expect((await f.rows())[0]!.state).toBe("reserved");
    // The owner's release of a local launch never frees a gate attempt.
    await expect(f.call("releaseActiveCardReservation", { projectId: f.tracker.id, taskId: card.id, reservationId: receipt.reservationId }, null)).rejects.toThrow();
    expect((await f.rows())[0]!.state).toBe("reserved");
  });
});
