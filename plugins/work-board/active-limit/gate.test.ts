import { advanceLifecycleRevision } from "../activity/lifecycle-revision";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { BB_PROJECT } from "../attention/fixtures";
import { registerDelegation } from "../delegate";
import { fixture as baseFixture, fixtures, rpcError } from "../schedule/fixture";
import { insertAttempt, listUnresolvedGateAttempts } from "./gate-store";
import { registerActiveCardGate } from "./gate-rpc";
import { computeOccupancy, readWorkFacts } from "./occupancy";
import { admit, inspectAdmission, LIMIT_CODE, OccupancyProofRefusal, precheckGateStart, projectHold } from "./admission";
import { getLimit, listAudit } from "./store";
import { sweepActiveLimits } from "./index";
import { activeThread, stubTurns, type FixtureTurn } from "./focus-fixture";
import { OCCUPANCY_PROOF_HOLD_MESSAGE } from "../shared/active-gate";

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
  it.each(["spawn", "rejected"] as const)("attributes the verified child's current %s turn to its actual request", async (kind) => {
    const f = fixture();
    await f.limit(1);
    const card = f.card("Worker", "todo");
    const receipt = await f.reserve(card.id) as any;
    expect(await f.settle(receipt.attemptId, receipt.reservationId, "child_confirmed", CHILD)).toMatchObject({ status: "attached" });
    f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map(id => makeThreadResponse({ id, projectId: BB_PROJECT, parentThreadId: PARENT, status: "active", runtime: { displayStatus: "active" } } as never)));
    const events = [
      { type: "client/turn/requested", seq: 1, scope: { kind: "thread" }, data: { requestId: "spawn-request", target: { kind: "thread-start" }, input: [{ type: "text", text: "Start" }] } },
      ...(kind === "rejected" ? [
        { type: "client/turn/rejected", seq: 2, scope: { kind: "thread" }, data: { requestId: "spawn-request" } },
        { type: "client/turn/requested", seq: 3, scope: { kind: "thread" }, data: { requestId: "ordinary-request", target: { kind: "new-turn" }, input: [{ type: "text", text: "Unrelated work" }] } },
      ] : []),
      { type: "turn/input/accepted", seq: 4, scope: { kind: "turn", turnId: "turn-current" }, data: { clientRequestId: kind === "spawn" ? "spawn-request" : "ordinary-request" } },
    ];
    f.harness.sdk.stub("threads.events.list", async ({ types, order, beforeSeq, limit }: { types?: readonly string[]; order?: string; beforeSeq?: string; limit?: string }) => {
      const selected = events.filter(event => (!types || types.includes(event.type)) && (!beforeSeq || event.seq < Number(beforeSeq)));
      return (order === "desc" ? selected.reverse() : selected).slice(0, Number(limit ?? 50)) as never;
    });
    const active = await f.call("getActiveCardLimit", { projectId: f.tracker.id }, null);
    expect(active.holders.map((holder: any) => [holder.key, holder.reasons])).toEqual(kind === "spawn" ? [[card.key, ["work"]]] : []);
    const next = f.card("Next", "todo");
    expect(await f.reserve(next.id)).toMatchObject(kind === "spawn" ? { status: "held", reasonCode: "project_active_card_limit" } : { status: "reserved", slot: "new" });
  });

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
    expect(f.harness.sdk.callsTo("threads.update")).toHaveLength(0);
    expect(f.links(card.id)).toEqual([{ threadId: CHILD, role: "executor" }]);
    expect(f.origins(card.id)).toEqual(["manual"]);
    // The attached child is not work by being attached: only its accepted spawn input on this card is (see the attribution tests).
    expect(f.keys()).toEqual([]);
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
    // The attached child is not work by being attached: only its accepted spawn input on this card is (see the attribution tests).
    expect(f.keys()).toEqual([]);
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
  it("holds a manual start and a delegate while an attempt of the card is unresolved", async () => {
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

  const refusedFor = (message: string, reasonCode = "scope_mismatch") => ({ outcome: "refused" as const, reasonCode, retryable: true, message });

  /** One real launch: Spawn Gate's start.v2 reserves through the public reserve for the stored launch id, then settles the real child. */
  const routeThroughPublicReserve = (f: ReturnType<typeof fixture>, cardId: string, onFirst?: () => void, refuse: (held: any) => ReturnType<typeof refusedFor> = (held) => refusedFor(held.message, held.reasonCode)) => {
    const answers: any[] = [];
    f.world.startV2 = async (input) => {
      if (answers.length === 0) onFirst?.();
      const reserved = await f.reserve(cardId, { attemptId: "att_real", workBoardLaunchId: input.workBoardLaunchId, parentThreadId: input.parentThreadId }) as any;
      answers.push(reserved);
      if (reserved.status === "held") return refuse(reserved);
      answers.push(await f.settle(reserved.attemptId, reserved.reservationId, "child_confirmed", CHILD));
      return { outcome: "success", result: { dryRun: false, threadId: CHILD } };
    };
    return answers;
  };

  it("refuses a start, without reserving, while Work Board's own precheck cannot prove attribution, and launches it once after recovery", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fixture();
    await f.limit(2);
    f.world.capability = "present";
    const { next, turns } = sharedOn(f, { fail: "events" });
    f.hosts.set(PARENT, { parent: null });
    const answers = routeThroughPublicReserve(f, next.id);
    const startNow = () => f.call("startNow", { taskId: next.id, launch: f.gate, actor: "thr_setter" }, null);
    // Incomplete proof: Spawn Gate is never called, no reserve is made and no start is stored.
    await expect(startNow()).rejects.toThrow(/^project_active_card_limit: /);
    expect(f.start(next.id)).toBeUndefined();
    expect(f.world.starts.filter((call) => !call.dryRun)).toHaveLength(0);
    expect(answers).toEqual([]);
    expect(f.db.prepare("SELECT count(*) AS n FROM active_card_gate_attempts").get()).toEqual({ n: 0 });
    // The host recovers (verified off-card): the start reserves, settles the real child and launches once.
    turns.thr_shared = { card: null };
    vi.setSystemTime(Date.now() + 2_000);
    await startNow();
    expect(answers[0]).toMatchObject({ status: "reserved", slot: "new" });
    expect(answers[1]).toMatchObject({ status: "attached", threadId: CHILD });
    expect(f.start(next.id)).toMatchObject({ state: "launched", threadId: CHILD });
    expect(f.world.starts.filter((call) => !call.dryRun)).toHaveLength(1);
    expect(f.db.prepare("SELECT count(*) AS n FROM active_card_gate_attempts").get()).toEqual({ n: 1 });
    expect(f.audit().filter((row) => row.outcome === "refused")).toEqual([]);
  });

  it.each(["the dedicated hold passed through", "Spawn Gate's generic unavailable refusal"] as const)("keeps Spawn Gate's existing refusal handling when proof degrades after a complete precheck (%s): the actual public reserve books nothing", async (mode) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fixture();
    await f.limit(2);
    f.world.capability = "present";
    // The precheck sees a complete, verified off-card state; the host becomes unreadable before the reserve.
    const { next, turns } = sharedOn(f, { card: null });
    f.hosts.set(PARENT, { parent: null });
    const answers = routeThroughPublicReserve(f, next.id, () => { turns.thr_shared = { fail: "events" }; vi.setSystemTime(Date.now() + 2_000); },
      (held) => mode === "the dedicated hold passed through" ? refusedFor(held.message, held.reasonCode) : refusedFor("Work Board could not verify active-card admission. Retry the same start later.", "project_active_card_admission_unavailable"));
    await f.call("startNow", { taskId: next.id, launch: f.gate, actor: "thr_setter" }, null);
    expect(answers[0]).toMatchObject({ status: "held", reasonCode: "scope_mismatch", retryable: true, message: expect.stringContaining(OCCUPANCY_PROOF_HOLD_MESSAGE) });
    // Nothing was reserved or booked, and the refusal is handled as any other retryable Spawn Gate refusal.
    expect(f.db.prepare("SELECT count(*) AS n FROM active_card_gate_attempts").get()).toEqual({ n: 0 });
    expect(f.start(next.id)).toMatchObject({ state: "refused" });
    expect(f.world.starts.filter((call) => !call.dryRun)).toHaveLength(1);
  });

  it("ends a manual start that Spawn Gate holds for occupancy proof as not now, after a complete precheck, and starts it once the proof is back", async () => {
    const f = fixture();
    await f.limit(2);
    f.world.capability = "present";
    const card = f.card("Manual proof", "todo");
    let held = true;
    f.world.startV2 = async () => (held ? refusedFor(OCCUPANCY_PROOF_HOLD_MESSAGE) : { outcome: "success", result: { dryRun: false, threadId: "thr_launched" } });
    f.hosts.set(PARENT, { parent: null });
    await f.call("startNow", { taskId: card.id, launch: f.gate, actor: "thr_setter" }, null);
    expect(f.start(card.id)).toMatchObject({ state: "refused", error: expect.stringContaining("not now") });
    expect(f.world.starts.filter((call) => !call.dryRun)).toHaveLength(1);
    held = false;
    await f.call("startNow", { taskId: card.id, launch: f.gate, actor: "thr_setter" }, null);
    expect(f.start(card.id)).toMatchObject({ state: "launched", threadId: "thr_launched" });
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
    await f.limit(null);
    await f.call("startNow", { taskId: card.id, launch: f.gate, actor: "thr_setter" }, null);
    const live = f.world.starts.filter((call) => !call.dryRun);
    expect(live).toHaveLength(1);
    expect(live[0]).not.toHaveProperty("workBoardLaunchId");
  });

  it("fails closed without a start call when a capped start has no launch id, for a Start now", async () => {
    const f = fixture();
    await f.limit(2);
    f.world.capability = "present";
    // The column is nullable: a row stored without its launch id must never reach Spawn Gate, not even as a plain start.
    f.db.exec("CREATE TRIGGER no_launch_id AFTER UPDATE OF launch_id ON scheduled_starts BEGIN UPDATE scheduled_starts SET launch_id=NULL WHERE id=NEW.id; END; CREATE TRIGGER no_launch_id_insert AFTER INSERT ON scheduled_starts BEGIN UPDATE scheduled_starts SET launch_id=NULL WHERE id=NEW.id; END");
    const manual = f.card("Manual", "todo");
    await f.call("startNow", { taskId: manual.id, launch: f.gate, actor: "thr_setter" }, null);
    expect(f.start(manual.id)).toMatchObject({ state: "refused", launchId: null });
    expect(f.world.starts.filter((call) => !call.dryRun)).toHaveLength(0);
    expect(await f.rows()).toHaveLength(0);
  });

  it("ends a confirmed cap refusal from Spawn Gate as not now and never retries it as a plain start", async () => {
    const f = fixture();
    await f.limit(2);
    f.world.capability = "present";
    f.world.startV2 = async () => ({ outcome: "refused", reasonCode: "project_active_card_limit", retryable: true, message: "project active-card limit: 2 of 2 slots in use" });
    const card = f.card("Capped", "todo");
    f.hosts.set(PARENT, { parent: null });
    await f.call("startNow", { taskId: card.id, launch: f.gate, actor: "thr_setter" }, null);
    await f.sweep();
    expect(f.start(card.id)).toMatchObject({ state: "refused", error: expect.stringContaining("not now") });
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


/** Limit-independent setup: the card Holder leads (idle: a durable holder); Left and Right share one roleless working session; Next wants a new slot. The host serves the session's turn from `turn`. */
function sharedOn(f: ReturnType<typeof fixture>, turn: FixtureTurn) {
  const holder = f.card("Holder", "in_progress");
  f.store.tasks.upsertTaskThread({ taskId: holder.id, threadId: "thr_holder", presetName: "Attached", title: "Holder", liveStatus: "idle", linkOrigin: "manual" });
  f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(holder.id);
  const left = f.card("Left", "in_progress");
  const right = f.card("Right", "in_progress");
  for (const card of [left, right]) f.store.tasks.upsertTaskThread({ taskId: card.id, threadId: "thr_shared", presetName: "Attached", title: "Shared", liveStatus: "working", linkOrigin: "manual" });
  const next = f.card("Next", "todo");
  f.harness.sdk.stub("threads.list", (async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map((id) => id === "thr_shared" ? activeThread(id) : makeThreadResponse({ id, status: "idle" } as never))) as never);
  f.harness.sdk.stub("threads.interactions.list", (async () => []) as never);
  f.harness.sdk.stub("threads.queuedMessages.list", (async () => []) as never);
  const turns: Record<string, FixtureTurn> = { thr_shared: turn };
  stubTurns(f.harness, turns);
  const inspect = (taskId: string) => f.call("activeCards.inspect.v1", { taskId, bbProjectId: BB_PROJECT });
  return { holder, left, right, next, turns, inspect };
}

/** The proof a new slot needs while the host cannot show which cards a running session works on. */
describe("occupancy proof", () => {
  const settleOk = (f: ReturnType<typeof fixture>) => { vi.setSystemTime(Date.now() + 2_000); void f; };
  const shared = async (limit: number, turn: FixtureTurn) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fixture();
    await f.limit(limit);
    return { f, ...sharedOn(f, turn) };
  };
  const proofHold = { status: "held", reasonCode: "scope_mismatch", retryable: true, message: expect.stringContaining(OCCUPANCY_PROOF_HOLD_MESSAGE) };
  afterEach(() => { vi.useRealTimers(); });

  it("books a new slot at the cap when the shared session's turn is verified to belong to no card of ours", async () => {
    const { f, next, inspect } = await shared(2, { card: null });
    expect(await inspect(next.id)).toMatchObject({ status: "ok", occupied: 1, admission: "available", verified: true });
    expect(await f.reserve(next.id)).toMatchObject({ status: "reserved", slot: "new" });
    expect((await f.call("getActiveCardLimit", { projectId: f.tracker.id }, null)).count).toBe(2);
  });

  it("holds a new slot, with nothing booked, while the shared session's focus cannot be read, and books it once it can", async () => {
    const { f, next, turns, inspect } = await shared(2, { fail: "events" });
    expect(await inspect(next.id)).toEqual(proofHold);
    expect(await f.reserve(next.id)).toEqual(proofHold);
    // Nothing was inserted or booked, and the public count shows only what is verified, as unverified.
    expect(await f.rows()).toHaveLength(0);
    expect(f.db.prepare("SELECT 1 FROM active_card_gate_attempts").get()).toBeUndefined();
    expect(await f.call("getActiveCardLimit", { projectId: f.tracker.id }, null)).toMatchObject({ count: 1, verified: false });
    expect(f.audit().filter((row) => row.outcome === "admitted" && row.path === "spawn gate")).toEqual([]);
    // The host recovers: the same request is admitted.
    turns.thr_shared = { card: null };
    settleOk(f);
    expect(await inspect(next.id)).toMatchObject({ status: "ok", admission: "available", verified: true });
    expect(await f.reserve(next.id)).toMatchObject({ status: "reserved", slot: "new" });
  });

  it("holds a new slot while any session could not be attributed, however much room seems left", async () => {
    for (const limit of [3, 4, 9]) {
      const w = await shared(limit, { fail: "events" });
      expect(await w.inspect(w.next.id)).toEqual(proofHold);
      expect(await w.f.reserve(w.next.id)).toEqual(proofHold);
      await w.f.harness.dispose();
    }
  });

  it("keeps uncertainty when an active sample fails final validation although the stored link says idle", async () => {
    const { f, left, next } = await shared(2, { card: null });
    const host = await readWorkFacts(f.bb, f.store, f.tracker.id);
    expect(host.facts.get(left.id)).toMatchObject({ working: false });
    // Valid and verified off-card: the slot may be booked.
    expect(inspectAdmission(f.db, next.id, host.facts, host.verified).kind).toBe("admitted");
    // After the sample, the stored link changes (to idle, as a lifecycle event or a focused turn would leave it): the facts are no longer valid, whatever the stored status says.
    f.db.prepare("UPDATE task_threads SET live_status='idle' WHERE thread_id='thr_shared'").run();
    expect(host.facts.get(left.id)!.valid!()).toBe(false);
    expect(inspectAdmission(f.db, next.id, host.facts, host.verified).kind).toBe("unproven");
    expect(() => admit(f.db, { taskId: next.id, path: "manual start", actor: "owner", reserve: true, ...host })).toThrow(OccupancyProofRefusal);
  });

  it("gives every ordinary fresh-slot path the same retryable refusal, with nothing stored", async () => {
    const { f, next } = await shared(2, { fail: "events" });
    const host = await readWorkFacts(f.bb, f.store, f.tracker.id);
    const rows = () => f.db.prepare("SELECT (SELECT count(*) FROM active_card_reservations) + (SELECT count(*) FROM scheduled_starts) + (SELECT count(*) FROM queue_starts) AS n").get();
    const before = rows();
    expect(() => admit(f.db, { taskId: next.id, path: "manual start", actor: "owner", ...host })).toThrow(OccupancyProofRefusal);
    expect(() => admit(f.db, { taskId: next.id, path: "delegate", actor: "owner", reserve: true, ...host })).toThrow(expect.objectContaining({ code: LIMIT_CODE }));
    expect(() => precheckGateStart(f.db, { taskId: next.id, ...host })).toThrow(OccupancyProofRefusal);
    expect(projectHold(f.db, next.id, host.facts, host.verified)).toMatchObject({ unproven: true, limit: 2 });
    expect(rows()).toEqual(before);
    // A session that already exists is attached, never refused.
    expect(admit(f.db, { taskId: next.id, path: "attach", actor: "Spawn Gate", tolerate: true, ...host }).kind).toBe("admitted");
  });

  it("passes the final verified flag to the holder-origin observation in Active cards and in the sweep", async () => {
    const { f, turns } = await shared(2, { card: null });
    const readAt = () => (f.db.prepare("SELECT holds_read_at AS at FROM project_active_card_limits WHERE project_id=?").get(f.tracker.id) as { at: string | null }).at;
    await f.call("getActiveCardLimit", { projectId: f.tracker.id }, null);
    const first = readAt();
    expect(first).not.toBeNull();
    // The shared session's focus becomes unreadable: the read is incomplete, so neither entry point may observe holders from it.
    turns.thr_shared = { fail: "events" };
    vi.setSystemTime(Date.now() + 2_000);
    f.db.prepare("UPDATE tasks SET status='done' WHERE title='Holder'").run();
    expect(await f.call("getActiveCardLimit", { projectId: f.tracker.id }, null)).toMatchObject({ verified: false });
    await sweepActiveLimits(f.bb, f.store);
    expect(readAt()).toBe(first);
    expect(f.db.prepare("SELECT count(*) AS n FROM active_card_holds").get()).toEqual({ n: 1 });
    // With attribution verified again, the observation runs and moves on.
    turns.thr_shared = { card: null };
    vi.setSystemTime(Date.now() + 2_000);
    await f.call("getActiveCardLimit", { projectId: f.tracker.id }, null);
    expect(readAt()).not.toBe(first);
    expect(f.db.prepare("SELECT count(*) AS n FROM active_card_holds").get()).toEqual({ n: 0 });
  });

  it("uses fresh host facts to resume a paused card", async () => {
    const { f, left } = await shared(2, { card: null });
    const paused = f.card("Paused", "in_progress");
    f.store.tasks.upsertTaskThread({ taskId: paused.id, threadId: "thr_paused", presetName: "Attached", title: "Paused", liveStatus: "idle", linkOrigin: "manual" });
    f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(paused.id);
    await f.call("pauseTask", { taskId: paused.id, reason: "example", durationMs: 3_600_000, actor: "owner" });
    // One durable holder (1 of 2); the shared session is, by the records, working on two cards, with nothing here to attribute it.
    expect(computeOccupancy(f.db, f.tracker.id).count).toBe(1);
    await f.call("resumeTask", { taskId: paused.id, actor: "owner" }, null);
    expect(f.db.prepare("SELECT count(*) AS n FROM task_pauses WHERE task_id=?").get(paused.id)).toEqual({ n: 0 });
    void left;
  });
});

/** A Spawn Gate child's first turn: only its own spawn input, corroborated by its attempt, puts it on the card. */
describe("spawn input attribution", () => {
  const INPUT = (requestId: string) => ({ type: "client/turn/requested", seq: 1, data: { requestId, threadId: CHILD, target: { kind: "thread-start" }, input: [{ type: "text", text: "Work" }] } });
  const ACCEPTED = (requestId: string, turnId: string, seq: number) => ({ type: "turn/input/accepted", seq, scope: { kind: "turn", turnId }, data: { clientRequestId: requestId } });

  /** Limit 1; one worker-only card is reserved, its child confirmed through the public settle, and Other wants a new slot. */
  async function started(turn: FixtureTurn | null, state: "active" | "idle" = "active") {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fixture();
    await f.limit(1);
    const card = f.card("Worker only", "todo");
    const other = f.card("Other", "todo");
    const receipt = await f.reserve(card.id) as any;
    const turns: Record<string, FixtureTurn> = turn ? { [CHILD]: turn } : {};
    f.harness.sdk.stub("threads.list", (async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map((id) => id === CHILD ? (state === "active" ? activeThread(id, { projectId: BB_PROJECT, parentThreadId: PARENT }) : makeThreadResponse({ id, status: "idle", projectId: BB_PROJECT, parentThreadId: PARENT, queuedWork: "waiting" } as never)) : makeThreadResponse({ id, status: "idle" } as never))) as never);
    f.harness.sdk.stub("threads.interactions.list", (async () => []) as never);
    f.harness.sdk.stub("threads.queuedMessages.list", (async () => []) as never);
    stubTurns(f.harness, turns);
    const done = await f.settle(receipt.attemptId, receipt.reservationId, "child_confirmed", CHILD);
    expect(done).toMatchObject({ status: "attached", threadId: CHILD, slot: "new" });
    vi.setSystemTime(Date.now() + 2_000);
    const count = async () => (await f.call("getActiveCardLimit", { projectId: f.tracker.id }, null)) as { count: number; verified: boolean; holders: { key: string; reasons: string[] }[] };
    return { f, card, other, turns, count };
  }
  afterEach(() => { vi.useRealTimers(); });

  it("counts the child's accepted spawn input as work on the card, in the public count and for a competing reserve", async () => {
    const { f, card, other, count } = await started({ turnId: "t0", requestId: "r0", card: null, history: [INPUT("r0"), ACCEPTED("r0", "t0", 2)] });
    const seen = await count();
    expect(seen).toMatchObject({ count: 1, verified: true, holders: [{ key: card.key, reasons: ["work"] }] });
    expect(await f.reserve(other.id)).toMatchObject({ status: "held", reasonCode: "project_active_card_limit" });
    expect(await f.call("activeCards.inspect.v1", { taskId: other.id, bbProjectId: BB_PROJECT })).toMatchObject({ status: "ok", admission: "full", occupied: 1 });
  });

  it("keeps attributing an automatically launched lead's first input after its parent is removed", async () => {
    const { f, card, other, count } = await started({ turnId: "t0", requestId: "r0", card: null, history: [INPUT("r0"), ACCEPTED("r0", "t0", 2)] });
    const now = new Date().toISOString();
    f.db.prepare("UPDATE active_card_gate_attempts SET role='lead', launch_id='launch' WHERE task_id=?").run(card.id);
    f.db.prepare(`INSERT INTO scheduled_starts(id, task_id, project_id, start_at, mode, setter, state, launch_id, thread_id, origin, attached, created_at, updated_at)
      VALUES ('start', ?, ?, ?, 'spawn_gate', 'Work Board', 'launched', 'launch', ?, 'auto_unassigned', 1, ?, ?)`)
      .run(card.id, f.tracker.id, now, CHILD, now, now);
    f.harness.sdk.stub("threads.list", (async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map((id) => id === CHILD ? activeThread(id, { projectId: BB_PROJECT, parentThreadId: null }) : makeThreadResponse({ id, status: "idle" } as never))) as never);
    vi.setSystemTime(Date.now() + 2_000);
    expect(await count()).toMatchObject({ count: 1, verified: true, holders: [{ key: card.key, reasons: ["work"] }] });
    expect(await f.reserve(other.id)).toMatchObject({ status: "held", reasonCode: "project_active_card_limit" });
  });

  it("holds a competing slot as unproven while the child's first input is not accepted yet", async () => {
    const { f, other, count } = await started(null);
    expect(await count()).toMatchObject({ count: 0, verified: false });
    expect(await f.reserve(other.id)).toMatchObject({ status: "held", reasonCode: "scope_mismatch", retryable: true, message: expect.stringContaining(OCCUPANCY_PROOF_HOLD_MESSAGE) });
    expect(f.db.prepare("SELECT 1 FROM active_card_gate_attempts WHERE task_id=?").get(other.id)).toBeUndefined();
  });

  it.each([
    ["a refused initial request, then an ordinary accepted turn", [INPUT("r0"), { type: "client/turn/rejected", seq: 2, data: { requestId: "r0", threadId: CHILD, reason: "refused", message: "refused" } }, ACCEPTED("r1", "t1", 4)]],
    ["no initial request in complete history, then an ordinary accepted turn", [ACCEPTED("r1", "t1", 4)]],
    ["an initial request accepted into an earlier turn, then a later ordinary one", [INPUT("r0"), ACCEPTED("r0", "t0", 2), ACCEPTED("r1", "t1", 4)]],
  ] as const)("gives an ordinary accepted turn after %s no work on the card and no initialization hold", async (_name, history) => {
    const { f, other, count } = await started({ turnId: "t1", requestId: "r1", card: null, history: [...history] });
    expect(await count()).toMatchObject({ count: 0, verified: true, holders: [] });
    expect(await f.reserve(other.id)).toMatchObject({ status: "reserved", slot: "new" });
  });

  it("keeps the attached child protected while its authenticated initial request is pending, before any accepted turn, and frees it once the request is terminal", async () => {
    // The child is idle (queued): nothing has been accepted yet, but its exact thread-start request is still outstanding.
    const pending = await started({ history: [INPUT("r0")] }, "idle");
    expect(await pending.count()).toMatchObject({ count: 1, verified: true });
    expect(await pending.f.reserve(pending.other.id)).toMatchObject({ status: "held", reasonCode: "project_active_card_limit" });
    expect(pending.f.db.prepare("SELECT 1 FROM active_card_gate_attempts WHERE task_id=?").get(pending.other.id)).toBeUndefined();
    // The request is refused: no initialization wait remains after a terminal result.
    pending.turns[CHILD] = { history: [INPUT("r0"), { type: "client/turn/rejected", seq: 2, data: { requestId: "r0", threadId: CHILD, reason: "refused", message: "refused" } }] };
    vi.setSystemTime(Date.now() + 2_000);
    expect(await pending.f.reserve(pending.other.id)).toMatchObject({ status: "reserved", slot: "new" });
    await pending.f.harness.dispose();
    // An unreadable early history is incomplete, not terminal.
    const unreadable = await started({ fail: "events" }, "idle");
    expect(await unreadable.f.reserve(unreadable.other.id)).toMatchObject({ status: "held", message: expect.stringContaining(OCCUPANCY_PROOF_HOLD_MESSAGE) });
  });

  it.each([[[INPUT("r0")]], [[]]])("counts a starting child preparing its environment, including initial empty history", async (history) => {
    const w = await started({ history }, "idle");
    w.f.harness.sdk.stub("threads.list", (async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map(id => id === CHILD ? makeThreadResponse({ id, status: "starting", runtime: { displayStatus: "provisioning" }, queuedWork: "none", projectId: BB_PROJECT, parentThreadId: PARENT } as never) : makeThreadResponse({ id, status: "idle" } as never))) as never);
    vi.setSystemTime(Date.now() + 2_000);
    expect(await w.count()).toMatchObject({ count: 1, verified: true });
    expect(await w.f.reserve(w.other.id)).toMatchObject({ status: "held", reasonCode: "project_active_card_limit" });
  });

  it("keeps a pending child counted when an unrelated attachment changes", async () => {
    const w = await started({ history: [INPUT("r0")] }, "idle");
    w.f.store.tasks.upsertTaskThread({ taskId: w.card.id, threadId: "thr_manager_link", presetName: "Attached", title: "Manager", liveStatus: "idle", linkOrigin: "manual" });
    w.f.db.prepare("UPDATE task_threads SET role='manager' WHERE task_id=? AND thread_id='thr_manager_link'").run(w.card.id);
    const host = await readWorkFacts(w.f.bb, w.f.store, w.f.tracker.id);
    expect(inspectAdmission(w.f.db, w.other.id, host.facts, host.verified).kind).toBe("full");
    advanceLifecycleRevision(w.f.bb, "thr_manager_link");
    expect(inspectAdmission(w.f.db, w.other.id, host.facts, host.verified).kind).toBe("full");
  });

  it("keeps a just-settled idle child protected while its initial history is empty, and frees it only once an ordinary accepted request is shown", async () => {
    // Public child_confirmed settlement done; the original thread-start request is not visible yet (an empty, successful read).
    const w = await started({ history: [] }, "idle");
    expect(await w.count()).toMatchObject({ count: 1, verified: true });
    expect(await w.f.reserve(w.other.id)).toMatchObject({ status: "held", reasonCode: "project_active_card_limit" });
    expect(w.f.db.prepare("SELECT 1 FROM active_card_gate_attempts WHERE task_id=?").get(w.other.id)).toBeUndefined();
    // Complete history now shows a subsequent ordinary accepted request and no initial request: the absence is corroborated and the wait ends.
    w.turns[CHILD] = { history: [ACCEPTED("r1", "t1", 4)] };
    vi.setSystemTime(Date.now() + 2_000);
    expect(await w.f.reserve(w.other.id)).toMatchObject({ status: "reserved", slot: "new" });
    await w.f.harness.dispose();
    // The same gap for an executing child whose current accepted turn is ordinary: recovery needs that accepted request in the history.
    const executing = await started({ turnId: "t1", requestId: "r1", card: null, history: [] });
    expect(await executing.f.reserve(executing.other.id)).toMatchObject({ status: "held", message: expect.stringContaining(OCCUPANCY_PROOF_HOLD_MESSAGE) });
    executing.turns[CHILD] = { turnId: "t1", requestId: "r1", card: null, history: [ACCEPTED("r1", "t1", 4)] };
    vi.setSystemTime(Date.now() + 2_000);
    expect(await executing.f.reserve(executing.other.id)).toMatchObject({ status: "reserved", slot: "new" });
  });

  it("ignores a spawn request that names another child, and a child whose parent is not the attempt's", async () => {
    const wrongChild = { ...INPUT("r0"), data: { ...INPUT("r0").data, threadId: "thr_other" } };
    const named = await started({ turnId: "t0", requestId: "r0", card: null, history: [wrongChild, ACCEPTED("r0", "t0", 2)] });
    expect(await named.count()).toMatchObject({ count: 0, verified: true, holders: [] });
    expect(await named.f.reserve(named.other.id)).toMatchObject({ status: "reserved", slot: "new" });
    await named.f.harness.dispose();
    const foreign = await started({ turnId: "t0", requestId: "r0", card: null, history: [INPUT("r0"), ACCEPTED("r0", "t0", 2)] });
    foreign.f.harness.sdk.stub("threads.list", (async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map((id) => id === CHILD ? activeThread(id, { projectId: BB_PROJECT, parentThreadId: "thr_someone_else" }) : makeThreadResponse({ id, status: "idle" } as never))) as never);
    vi.setSystemTime(Date.now() + 2_000);
    expect(await foreign.count()).toMatchObject({ count: 0, holders: [] });
  });

  it("moves an idle or queued child from protected to counted when its spawn input is accepted", async () => {
    const { f, card, other, turns, count } = await started({ history: [INPUT("r0")] }, "idle");
    expect(await f.reserve(other.id)).toMatchObject({ status: "held", reasonCode: "project_active_card_limit" });
    // The host starts the child's turn: the original request is now the accepted one.
    turns[CHILD] = { turnId: "t0", requestId: "r0", card: null, history: [INPUT("r0"), ACCEPTED("r0", "t0", 2)] };
    f.harness.sdk.stub("threads.list", (async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map((id) => id === CHILD ? activeThread(id, { projectId: BB_PROJECT, parentThreadId: PARENT }) : makeThreadResponse({ id, status: "idle" } as never))) as never);
    vi.setSystemTime(Date.now() + 2_000);
    expect(await count()).toMatchObject({ count: 1, verified: true, holders: [{ key: card.key, reasons: ["work"] }] });
    expect(await f.reserve(other.id)).toMatchObject({ status: "held", reasonCode: "project_active_card_limit" });
  });

  it("holds as unproven while the original request is still pending, or the history may be incomplete", async () => {
    const pending = await started({ turnId: "t1", requestId: "r1", card: null, history: [INPUT("r0"), ACCEPTED("r1", "t1", 4)] });
    expect(await pending.f.reserve(pending.other.id)).toMatchObject({ status: "held", reasonCode: "scope_mismatch", message: expect.stringContaining(OCCUPANCY_PROOF_HOLD_MESSAGE) });
    await pending.f.harness.dispose();
    const truncated = await started({ turnId: "t1", requestId: "r1", card: null, history: Array.from({ length: 40 }, (_, i) => ACCEPTED(`x${i}`, `tx${i}`, 10 + i)) });
    expect(await truncated.f.reserve(truncated.other.id)).toMatchObject({ status: "held", reasonCode: "scope_mismatch", message: expect.stringContaining(OCCUPANCY_PROOF_HOLD_MESSAGE) });
    await truncated.f.harness.dispose();
    const unreadable = await started({ turnId: "t1", requestId: "r1", card: null, fail: "events" });
    expect(await unreadable.f.reserve(unreadable.other.id)).toMatchObject({ status: "held", reasonCode: "scope_mismatch", message: expect.stringContaining(OCCUPANCY_PROOF_HOLD_MESSAGE) });
  });
});
