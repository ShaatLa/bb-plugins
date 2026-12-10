import { createHash } from "node:crypto";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { createActiveCardLedger } from "./active-card-ledger";
import { createActiveCardRecovery } from "./active-card-recovery";
import { createActiveCards } from "./active-cards";
import plugin from "./server";

const PROJECT = "proj_sample";
const PARENT = "thr_parent";
const DECISION = { decisionId: "decision-example-1", decisionRevision: 2, optionId: "option-example-1" };
const OPERATOR = "thr_lead";
const at = (time: string) => ({ at: `2026-01-02T${time}.000Z`, source: "test:record" });
const FACTS = { attachedAt: at("03:00:01"), finalMessageAt: at("03:00:03"), detachedMissingAt: at("03:00:04") };
// An original Staffing v1 binding digest: 64 lowercase hex characters.
const BOUND = "a1".repeat(32);
const SPAWN_ERROR = "2026-01-02T03:00:02.000Z";
const DISPATCHED = "2026-01-02T03:00:00.000Z";
const pairs = [
  { cardKey: "EXA-11", attemptId: "attempt-aaaa-0001", reservationId: "reservation-aaaa-0001", childId: "thr_childaaaa", staffing: false },
  { cardKey: "EXA-22", attemptId: "attempt-bbbb-0002", reservationId: "reservation-bbbb-0002", childId: "thr_childbbbb", staffing: true },
  { cardKey: "EXA-33", attemptId: "attempt-cccc-0003", reservationId: "reservation-cccc-0003", childId: "thr_childcccc", staffing: false },
] as const;

type Pair = (typeof pairs)[number];
const peer = { experimental_caller: { kind: "plugin", pluginId: "work-board" } } as const;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const gone = () => Object.assign(new Error("gone"), { code: "thread_not_found" });
const localIdOf = (pair: Pair) => `${pair.staffing ? "staffing" : "ordinary"}:${pair.attemptId}`;
const taskOf = (pair: Pair) => `task_${pair.cardKey}`;
const request = (pair: Pair, patch: Record<string, unknown> = {}) => ({
  phase: "close", ...DECISION, operatorThreadId: OPERATOR, taskId: taskOf(pair), taskKey: pair.cardKey, workBoardProjectId: "tracker",
  bbProjectId: PROJECT, parentThreadId: PARENT, role: "executor",
  attemptId: pair.attemptId, reservationId: pair.reservationId, childThreadId: pair.childId, facts: FACTS, expectedDispatchAt: DISPATCHED, ...patch,
});
const admitted = { actual: { providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "high", tier: "standard" }, catalogRevision: "catalog-example" };

/** What a healthy install pins from the three launch rows; written directly so a test can change the rows afterwards. */
function installGrant(db: Db, patch: { header?: Record<string, unknown>; pair?: (index: number) => Record<string, unknown> } = {}) {
  const header = { one: 1, decision_id: DECISION.decisionId, decision_revision: DECISION.decisionRevision, option_id: DECISION.optionId,
    installed_by: "thr_manager", installed_at: "2026-01-02T02:00:00.000Z", ...patch.header };
  db.prepare(`INSERT INTO active_card_operator_grant_v1 (${Object.keys(header).join(", ")}) VALUES (${Object.keys(header).map(() => "?").join(", ")})`).run(...Object.values(header));
  pairs.forEach((pair, index) => {
    const row = { attempt_id: pair.attemptId, reservation_id: pair.reservationId, child_id: pair.childId, task_key: pair.cardKey, task_id: `task_${pair.cardKey}`,
      work_board_project_id: "tracker", bb_project_id: PROJECT, parent_thread_id: PARENT, role: "executor",
      local_id: `${pair.staffing ? "staffing" : "ordinary"}:${pair.attemptId}`, request_digest: `digest-${pair.staffing ? "staffing" : "ordinary"}:${pair.attemptId}`,
      staffing: pair.staffing ? 1 : 0, ...patch.pair?.(index) };
    db.prepare(`INSERT INTO active_card_operator_grant_pair_v1 (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
  });
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { vi.useRealTimers(); for (const cleanup of cleanups.splice(0)) await cleanup(); });

type Db = ReturnType<ReturnType<typeof createFakePluginHost>["bb"]["storage"]["database"]>;
function seedRow(db: Db, local: string, fields: Record<string, unknown> = {}) {
  const row = { local_id: local, attempt_id: local.replace(/^[a-z-]+:/, ""), task_id: "task_x", bb_project_id: PROJECT, parent_thread_id: PARENT,
    role: "executor", work_board_launch_id: null, request_digest: `digest-${local}`, card_key: "EXA-0", source_branch: "main",
    source_commit: "a".repeat(40), phase: "unknown", reservation_id: null, token_digest: null, child_id: null,
    dispatch_at: DISPATCHED, marker: null, child_at: null, ...fields };
  db.prepare(`INSERT INTO active_card_launches_v1 (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`)
    .run(...Object.values(row));
}
function seedPair(db: Db, pair: Pair, fields: Record<string, unknown> = {}) {
  seedRow(db, localIdOf(pair), { attempt_id: pair.attemptId, task_id: taskOf(pair), card_key: pair.cardKey,
    reservation_id: pair.reservationId, token_digest: digest(pair.attemptId), marker: "marker", ...fields });
}
function seedSpawnError(db: Db, fields: Record<string, unknown> = {}) {
  const row = { timestamp: SPAWN_ERROR, projectId: PROJECT, operation: "start", reason: "spawn_error", parentThreadId: PARENT, card: pairs[1].cardKey,
    sourceCommit: null, stderr: null, ...fields };
  db.prepare(`INSERT INTO gate_refusal_events (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
}
function seedStaffing(db: Db, pair: Pair, receipt: object | null = { status: "unknown", message: "The launch may have started." }, tuple: string | null = JSON.stringify(admitted)) {
  if (!db.prepare("SELECT 1 FROM gate_refusal_events WHERE reason = 'spawn_error'").get()) seedSpawnError(db);
  if (tuple !== null) db.prepare("INSERT OR REPLACE INTO staffing_admitted_tuple_v1 VALUES (?, ?)").run(pair.attemptId, tuple);
  if (receipt) db.prepare("INSERT OR REPLACE INTO staffing_receipts_v1 VALUES (?, 'settled', ?, ?)").run(pair.attemptId, BOUND, JSON.stringify({ attemptId: pair.attemptId, ...receipt }));
}
const releasedReceipt = (pair: Pair, threadId: string | null = pair.childId) => ({ status: "released", attemptId: pair.attemptId, reservationId: pair.reservationId,
  taskId: taskOf(pair), workBoardProjectId: "tracker", bbProjectId: PROJECT, slot: "new", threadId });

async function setup() {
  // What the host reports about Work Board; a test replaces `list` to roll it back, disable it or make the read fail.
  const wb = { list: async (..._args: unknown[]): Promise<unknown> => ({ plugins: [{ id: "work-board", enabled: true, version: "0.185.0" }] }) };
  let { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate", sdk: {
    projects: { list: async () => [{ id: PROJECT, name: "Sample" }] },
    threads: { get: async () => { throw gone(); }, list: async () => [], events: { list: async () => [] } },
  } });
  const stubs = () => {
    harness.sdk.stub("plugins.list", async (...args: unknown[]) => wb.list(...args));
    harness.sdk.stub("threads.get", vi.fn(async () => { throw gone(); }));
    harness.sdk.stub("threads.list", vi.fn(async () => []));
    harness.sdk.stub("threads.events.list", vi.fn(async () => []));
    harness.sdk.stub("plugins.callRpc", vi.fn(async ({ input }: { input: { attemptId: string; reservationId: string } }) => {
      const pair = pairs.find(entry => entry.attemptId === input.attemptId)!;
      return releasedReceipt(pair);
    }));
  };
  stubs();
  await plugin(bb);
  installGrant(bb.storage.database());
  cleanups.push(() => harness.lifecycle.dispose());
  const h = {
    get harness() { return harness; }, db: () => bb.storage.database(), wb,
    close: (pair: Pair, patch: Record<string, unknown> = {}, caller: unknown = peer) =>
      harness.behavior.callRpc("activeCards.operatorClose.v1", request(pair, patch), caller as never) as Promise<{ status: string; message?: string; retryable?: boolean; dispatchAt?: string }>,
    settleCalls: () => harness.sdk.callsTo("plugins.callRpc").length,
    reload: async () => { ({ bb, harness } = await harness.lifecycle.reload(plugin)); stubs(); },
    row: (pair: Pair) => h.db().prepare("SELECT phase, child_id AS childId, token_digest AS tokenDigest, reservation_id AS reservationId FROM active_card_launches_v1 WHERE attempt_id = ?").get(pair.attemptId) as
      { phase: string; childId: string | null; tokenDigest: string | null; reservationId: string | null },
    record: (pair: Pair) => h.db().prepare("SELECT * FROM active_card_operator_close_v1 WHERE attempt_id = ?").get(pair.attemptId) as Record<string, string> | undefined,
    receipt: (pair: Pair) => { const row = h.db().prepare("SELECT outcome FROM staffing_receipts_v1 WHERE attempt_id = ?").get(pair.attemptId) as { outcome: string } | undefined; return row && JSON.parse(row.outcome); },
  };
  return h;
}
/** Everything a refused or failed close must leave exactly as it was: every row of every table in the plugin's database, grant mirror included. */
function snapshot(h: Awaited<ReturnType<typeof setup>>) {
  const db = h.db();
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map(table => table.name);
  expect(tables).toEqual(expect.arrayContaining(["active_card_launches_v1", "active_card_operator_close_v1", "active_card_operator_grant_v1",
    "active_card_operator_grant_pair_v1", "staffing_receipts_v1", "staffing_admitted_tuple_v1"]));
  return JSON.stringify(tables.map(name => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
}
// A definite contradiction is a final `held` result; only the caller and the pair itself are refused.
const refusal = async (promise: Promise<unknown>, code: string, reasonCode?: string) => {
  const message = reasonCode ? { message: expect.stringMatching(new RegExp(`^${reasonCode}:`)) } : {};
  if (code === "conflict") expect(await promise).toMatchObject({ status: "held", retryable: false, ...message });
  else await expect(promise).rejects.toMatchObject({ code, ...message });
};

it.each(pairs)("closes the exact $cardKey attempt as child_stopped with the historical child kept and the audit saved", async pair => {
  const h = await setup();
  seedPair(h.db(), pair);
  if (pair.staffing) seedStaffing(h.db(), pair);
  const result = await h.close(pair);
  expect(result).toEqual({ status: "closed", attemptId: pair.attemptId, reservationId: pair.reservationId, childThreadId: pair.childId, dispatchAt: DISPATCHED });
  expect(h.row(pair)).toMatchObject({ phase: "released", childId: pair.childId, reservationId: pair.reservationId });
  const settles = h.harness.sdk.callsTo("plugins.callRpc");
  expect(settles).toHaveLength(1);
  expect(JSON.stringify(settles)).toContain('"activeCards.settle.v1"');
  expect(JSON.stringify(settles)).toContain(`"outcome":"child_stopped","threadId":"${pair.childId}","operatorClose":true`);
  expect(JSON.stringify(settles).match(/operatorClose/g)).toHaveLength(1);
  expect(JSON.stringify(settles)).not.toContain("no_start");
  expect(JSON.stringify(settles)).not.toContain("child_confirmed");
  expect(h.record(pair)).toMatchObject({ state: "closed", decision_id: DECISION.decisionId, decision_revision: 2, option_id: DECISION.optionId,
    operator: OPERATOR, child_id: pair.childId, card_key: pair.cardKey, task_id: taskOf(pair) });
  expect(JSON.parse(h.record(pair)!.facts)).toEqual(FACTS);
  expect(JSON.parse(h.record(pair)!.observed)).toMatchObject({ threadGet: "thread_not_found", listedExactId: false });
  expect(h.record(pair)!.authorized_at).toBeTruthy();
  expect(h.record(pair)!.closed_at).toBeTruthy();
});

it("recovers the original started receipt for the staffing pair only, as unconfirmed pending, with the audit note, and leaves the other two staffing records alone", async () => {
  const h = await setup();
  for (const pair of pairs) seedPair(h.db(), pair);
  seedStaffing(h.db(), pairs[1]);
  const before = h.db().prepare("SELECT COUNT(*) AS n FROM staffing_receipts_v1").get();
  for (const pair of pairs) expect(await h.close(pair)).toMatchObject({ status: "closed" });
  expect(h.receipt(pairs[1])).toEqual({ ...admitted, attemptId: pairs[1].attemptId, status: "started", threadId: pairs[1].childId, attachment: "pending" });
  expect(h.db().prepare("SELECT COUNT(*) AS n FROM staffing_receipts_v1").get()).toEqual(before);
  expect(h.db().prepare("SELECT COUNT(*) AS n FROM staffing_admitted_tuple_v1").get()).toEqual({ n: 1 });
  expect(JSON.parse(h.record(pairs[1])!.staffing)).toMatchObject({ action: "recover_started_receipt", attachment: "pending", previous: "unknown",
    note: expect.stringContaining(`owner decision ${DECISION.decisionId}`), facts: FACTS });
  expect(h.record(pairs[1])!.staffing).toContain(OPERATOR);
  expect(h.record(pairs[0])!.staffing).toBeNull();
  expect(h.record(pairs[2])!.staffing).toBeNull();
});

it("keeps an existing truthful started receipt for the same child and refuses a different child", async () => {
  const keep = await setup();
  seedPair(keep.db(), pairs[1]);
  seedStaffing(keep.db(), pairs[1], { ...admitted, status: "started", threadId: pairs[1].childId, attachment: "confirmed" });
  const receipt = keep.receipt(pairs[1]);
  expect(await keep.close(pairs[1])).toMatchObject({ status: "closed" });
  expect(keep.receipt(pairs[1])).toEqual(receipt);

  const other = await setup();
  seedPair(other.db(), pairs[1]);
  seedStaffing(other.db(), pairs[1], { ...admitted, status: "started", threadId: "thr_someoneelse", attachment: "pending" });
  const state = snapshot(other);
  await refusal(other.close(pairs[1]), "conflict", "staffing_child_mismatch");
  expect(snapshot(other)).toBe(state);
  expect(other.settleCalls()).toBe(0);
});

it.each([
  ["a missing admitted tuple", (db: Db) => seedStaffing(db, pairs[1], { status: "unknown", message: "m" }, null)],
  ["an unparsable admitted tuple", (db: Db) => seedStaffing(db, pairs[1], { status: "unknown", message: "m" }, "{not json")],
  ["a partial admitted tuple", (db: Db) => seedStaffing(db, pairs[1], { status: "unknown", message: "m" }, JSON.stringify({ actual: { providerId: "claude-code" } }))],
  ["no receipt row", (db: Db) => seedStaffing(db, pairs[1], null)],
  ["a refused receipt", (db: Db) => seedStaffing(db, pairs[1], { status: "refused", reasonCode: "gate_refused", message: "m" })],
  ["a receipt still being settled", (db: Db) => { seedStaffing(db, pairs[1]); db.prepare("UPDATE staffing_receipts_v1 SET phase = 'admission'").run(); }],
  ["an unreadable receipt", (db: Db) => db.prepare("INSERT INTO staffing_receipts_v1 VALUES (?, 'settled', NULL, 'oops')").run(pairs[1].attemptId)],
])("stops the staffing pair with %s before spending the grant and reconstructs nothing", async (_name, arrange) => {
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  h.db().prepare("INSERT OR IGNORE INTO staffing_admitted_tuple_v1 VALUES (?, ?)").run("other-attempt", JSON.stringify(admitted));
  arrange(h.db());
  const state = snapshot(h);
  await refusal(h.close(pairs[1]), "conflict");
  expect(snapshot(h)).toBe(state);
  expect(h.settleCalls()).toBe(0);
  expect(h.harness.sdk.callsTo("threads.get")).toHaveLength(0);
});

it.each([
  ["a caller that is not a plugin", { experimental_caller: { kind: "client" } }],
  ["another plugin", { experimental_caller: { kind: "plugin", pluginId: "agent-board" } }],
])("refuses %s without reading or writing anything", async (_name, caller) => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  const state = snapshot(h);
  await expect(h.close(pairs[0], {}, caller)).rejects.toThrow("requires Work Board");
  expect(snapshot(h)).toBe(state);
  expect(h.harness.sdk.callsTo("threads.get")).toHaveLength(0);
  expect(h.settleCalls()).toBe(0);
});

it.each([
  ["a fourth pair", { attemptId: "attempt-zzzz-9999" }],
  ["a swapped child", { childThreadId: pairs[1].childId }],
  ["another reservation", { reservationId: pairs[1].reservationId }],
  ["another card key", { taskKey: "EXA-9999" }],
])("refuses %s with nothing read and nothing written", async (_name, patch) => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  seedPair(h.db(), pairs[1]);
  const state = snapshot(h);
  await refusal(h.close(pairs[0], patch), "forbidden", "pair_not_allowed");
  expect(snapshot(h)).toBe(state);
  expect(h.harness.sdk.callsTo("threads.get")).toHaveLength(0);
  expect(h.settleCalls()).toBe(0);
});

it.each([
  ["another decision", { decisionId: "decision-example-9" }],
  ["another revision", { decisionRevision: 1 }],
  ["another option", { optionId: "decision-example-9" }],
  ["a malformed operator", { operatorThreadId: "lead" }],
  ["an extra field", { extra: true }],
  ["an unknown phase", { phase: "replay" }],
  ["a non-time fact", { facts: { attachedAt: "yesterday" } }],
])("rejects %s at the contract", async (_name, patch) => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  const state = snapshot(h);
  await expect(h.close(pairs[0], patch)).rejects.toBeTruthy();
  expect(snapshot(h)).toBe(state);
  expect(h.settleCalls()).toBe(0);
});

it.each([
  ["a different task", { task_id: "task_other" }, "binding_changed"],
  ["a different project", { bb_project_id: "proj_other" }, "binding_changed"],
  ["a different card key", { card_key: "EXA-0" }, "binding_changed"],
  ["a launch that already has a child", { child_id: pairs[1].childId, phase: "child_confirmed" }, "state_changed"],
  ["a launch that was released", { phase: "released" }, "state_changed"],
  ["a launch that is still dispatching", { phase: "dispatching" }, "state_changed"],
  ["a launch that was attached", { phase: "attached" }, "state_changed"],
  ["a launch with a valid token", { token_digest: digest("live") }, "admission_live"],
])("leaves %s fenced and writes nothing", async (_name, fields, code) => {
  const h = await setup();
  seedPair(h.db(), pairs[0], fields);
  if (code === "admission_live") h.db().prepare("INSERT INTO tokens VALUES (?, ?, ?, ?, ?)").run(digest("live"), PROJECT, PARENT, "brief", Date.now() + 60_000);
  const state = snapshot(h);
  await refusal(h.close(pairs[0]), "conflict", code);
  expect(snapshot(h)).toBe(state);
  expect(h.settleCalls()).toBe(0);
});

it("refuses a staffing row for an ordinary pair and an ordinary row for the staffing pair", async () => {
  const ordinary = await setup();
  seedPair(ordinary.db(), pairs[0], { local_id: `staffing:${pairs[0].attemptId}` });
  await refusal(ordinary.close(pairs[0]), "conflict", "binding_changed");
  const staffed = await setup();
  seedPair(staffed.db(), pairs[1], { local_id: `staffing-v2:${pairs[1].attemptId}` });
  seedStaffing(staffed.db(), pairs[1]);
  await refusal(staffed.close(pairs[1]), "conflict", "binding_changed");
  const missing = await setup();
  await refusal(missing.close(pairs[0]), "conflict", "row_missing");
});

it.each(["reserved", "off", "dispatching", "unknown", "child_confirmed", "no_start"])("holds the pair while another admission on the card is %s", async phase => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  seedRow(h.db(), "ordinary:other", { task_id: taskOf(pairs[0]), card_key: pairs[0].cardKey, phase, reservation_id: "r-other" });
  const state = snapshot(h);
  await refusal(h.close(pairs[0]), "conflict", "admission_active");
  expect(snapshot(h)).toBe(state);
  expect(h.harness.sdk.callsTo("threads.get")).toHaveLength(0);
});

it("matches the card by task id or by card key and ignores other cards and finished launches", async () => {
  const byKey = await setup();
  seedPair(byKey.db(), pairs[0]);
  seedRow(byKey.db(), "ordinary:rival", { task_id: "task_different", card_key: pairs[0].cardKey, phase: "dispatching" });
  await refusal(byKey.close(pairs[0]), "conflict", "admission_active");
  const byTask = await setup();
  seedPair(byTask.db(), pairs[0]);
  seedRow(byTask.db(), "ordinary:rival", { task_id: taskOf(pairs[0]), card_key: "EXA-0", phase: "reserved", reservation_id: "r" });
  await refusal(byTask.close(pairs[0]), "conflict", "admission_active");
  const clear = await setup();
  seedPair(clear.db(), pairs[0]);
  seedRow(clear.db(), "ordinary:elsewhere", { task_id: "task_other", card_key: "EXA-5", phase: "dispatching" });
  seedRow(clear.db(), "ordinary:done", { task_id: taskOf(pairs[0]), card_key: pairs[0].cardKey, phase: "released", child_id: "thr_old" });
  seedRow(clear.db(), "ordinary:live", { task_id: taskOf(pairs[0]), card_key: pairs[0].cardKey, phase: "attached", child_id: "thr_live" });
  expect(await clear.close(pairs[0])).toMatchObject({ status: "closed" });
});

it("holds the pair while another admission on the card has a valid token even if its phase is finished", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  seedRow(h.db(), "ordinary:token", { task_id: taskOf(pairs[0]), card_key: pairs[0].cardKey, phase: "released", child_id: "thr_old", token_digest: digest("tok") });
  h.db().prepare("INSERT INTO tokens VALUES (?, ?, ?, ?, ?)").run(digest("tok"), PROJECT, PARENT, "brief", Date.now() + 60_000);
  await refusal(h.close(pairs[0]), "conflict", "admission_live");
  h.db().prepare("UPDATE tokens SET expires = ?").run(Date.now() - 1);
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed" });
});

it("tells a refused reserve_pending row from a reserve call that may still be in flight", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  // Bound by an earlier process, nothing ever written to it: no call of this process can be awaiting it.
  seedRow(h.db(), "ordinary:refused", { task_id: taskOf(pairs[0]), card_key: pairs[0].cardKey, phase: "reserve_pending", dispatch_at: null });
  await h.reload();
  vi.useFakeTimers({ toFake: ["Date"] });
  // Within a reserve call's lifetime of this process opening the ledger, nothing is proven.
  await refusal(h.close(pairs[0]), "conflict", "reserve_in_flight");
  vi.setSystemTime(Date.now() + 31_000);
  // A row this process bound after opening can still be awaiting its reserve call, however old it looks.
  seedRow(h.db(), "ordinary:fresh", { task_id: taskOf(pairs[0]), card_key: pairs[0].cardKey, phase: "reserve_pending", dispatch_at: null });
  await refusal(h.close(pairs[0]), "conflict", "reserve_in_flight");
  h.db().prepare("DELETE FROM active_card_launches_v1 WHERE local_id = 'ordinary:fresh'").run();
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed" });
});

it("never treats a reserve_pending row with any written column as refused", async () => {
  for (const fields of [{ reservation_id: "r" }, { token_digest: "t" }, { marker: "m" }, { child_id: "thr_x" }, { dispatch_at: DISPATCHED }]) {
    const h = await setup();
    seedPair(h.db(), pairs[0]);
    seedRow(h.db(), "ordinary:odd", { task_id: taskOf(pairs[0]), card_key: pairs[0].cardKey, phase: "reserve_pending", dispatch_at: null, ...fields });
    await h.reload();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 60_000);
    await refusal(h.close(pairs[0]), "conflict", "reserve_in_flight");
    vi.useRealTimers();
  }
});

it("leaves the pair fenced when the host still returns the child or an unclear answer", async () => {
  const visible = await setup();
  seedPair(visible.db(), pairs[0]);
  visible.harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: pairs[0].childId, projectId: PROJECT }));
  const state = snapshot(visible);
  await refusal(visible.close(pairs[0]), "conflict", "child_visible");
  expect(snapshot(visible)).toBe(state);
  for (const error of [new Error("host down"), Object.assign(new Error("denied"), { code: "forbidden" }), Object.assign(new Error("gone?"), { status: 404 })]) {
    const h = await setup();
    seedPair(h.db(), pairs[0]);
    h.harness.sdk.stub("threads.get", async () => { throw error; });
    const before = snapshot(h);
    expect(await h.close(pairs[0])).toMatchObject({ status: "held", message: expect.stringMatching(/^read_unavailable:/), retryable: true });
    expect(snapshot(h)).toBe(before);
    expect(h.settleCalls()).toBe(0);
  }
});

it("looks the exact child up by ID in the archived and live listings, with no parent, project or offset to hide it", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  const list = vi.fn(async ({ threadIds }: { threadIds: string[] }) => threadIds.includes("thr_nobody") ? [] : []);
  h.harness.sdk.stub("threads.list", list);
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed" });
  const calls = (list.mock.calls as [Record<string, unknown>][]).map(([arg]) => arg);
  expect(calls.map(arg => arg.archived).sort()).toEqual([false, true]);
  for (const arg of calls) {
    expect(arg).toMatchObject({ threadIds: [pairs[0].childId], includeHidden: true });
    for (const key of ["parentThreadId", "projectId", "offset"]) expect(arg).not.toHaveProperty(key);
  }
});

it.each([true, false])("refuses a child the exact-ID listing returns (archived %s), wherever it would sit in a paged list", async archived => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  // The host would return this thread on page 101 of an offset scan; the exact-ID filter cannot miss it.
  h.harness.sdk.stub("threads.list", async (arg: { archived: boolean; threadIds: string[] }) =>
    arg.archived === archived ? [makeThreadResponse({ id: arg.threadIds[0], projectId: PROJECT })] : []);
  const state = snapshot(h);
  await refusal(h.close(pairs[0]), "conflict", archived ? "child_archived" : "child_visible");
  expect(snapshot(h)).toBe(state);
  expect(h.settleCalls()).toBe(0);
});

it("holds on a listing error or an answer that is not complete for the exact ID", async () => {
  const cases: [string, unknown][] = [
    ["a listing error", () => { throw new Error("down"); }],
    ["a result as long as the limit", () => Array.from({ length: 10 }, (_, i) => makeThreadResponse({ id: `thr_x${i}`, projectId: PROJECT }))],
    ["a result that is not a list", () => ({ threads: [] })],
  ];
  for (const [name, answer] of cases) {
    const h = await setup();
    seedPair(h.db(), pairs[0]);
    h.harness.sdk.stub("threads.list", async () => (answer as () => unknown)());
    const state = snapshot(h);
    expect(await h.close(pairs[0]), name).toMatchObject({ status: "held", retryable: true, message: expect.stringMatching(/^read_unavailable:/) });
    expect(snapshot(h), name).toBe(state);
  }
});

it("rechecks direct visibility after the listing and refuses a child that appears in between", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  let reads = 0;
  h.harness.sdk.stub("threads.get", async () => {
    if (++reads === 1) throw gone();
    return makeThreadResponse({ id: pairs[0].childId, projectId: PROJECT });
  });
  const state = snapshot(h);
  await refusal(h.close(pairs[0]), "conflict", "child_visible");
  expect(reads).toBe(2);
  expect(snapshot(h)).toBe(state);
  expect(h.settleCalls()).toBe(0);
});

it("refuses when the launch row changes while the host is being read", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  h.harness.sdk.stub("threads.list", async () => {
    h.db().prepare("UPDATE active_card_launches_v1 SET marker = 'changed' WHERE attempt_id = ?").run(pairs[0].attemptId);
    return [];
  });
  await refusal(h.close(pairs[0]), "conflict", "state_changed");
  expect(h.record(pairs[0])).toBeUndefined();
  expect(h.settleCalls()).toBe(0);
  expect(h.row(pairs[0]).phase).toBe("unknown");
});

it("refuses when another admission appears on the card while the host is being read", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  let seeded = false;
  h.harness.sdk.stub("threads.list", async () => {
    if (!seeded) seedRow(h.db(), "ordinary:late", { task_id: taskOf(pairs[0]), card_key: pairs[0].cardKey, phase: "reserve_pending", dispatch_at: null });
    seeded = true;
    return [];
  });
  await refusal(h.close(pairs[0]), "conflict", "reserve_in_flight");
  expect(h.record(pairs[0])).toBeUndefined();
  expect(h.row(pairs[0]).phase).toBe("unknown");
});

it("spends the grant once and returns the stored result on an exact replay without writing or calling anything", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  seedStaffing(h.db(), pairs[1]);
  const first = await h.close(pairs[1]);
  const state = snapshot(h);
  const calls = [h.settleCalls(), h.harness.sdk.callsTo("threads.get").length, h.harness.sdk.callsTo("threads.list").length];
  expect(await h.close(pairs[1])).toEqual(first);
  expect(await h.close(pairs[1], { facts: {} })).toEqual(first);
  expect(snapshot(h)).toBe(state);
  expect([h.settleCalls(), h.harness.sdk.callsTo("threads.get").length, h.harness.sdk.callsTo("threads.list").length]).toEqual(calls);
  await refusal(h.close(pairs[1], { operatorThreadId: "thr_other" }), "conflict", "grant_spent");
  await expect(h.close(pairs[1], { taskId: "task_other" })).rejects.toThrow("pair_not_allowed");
  expect(snapshot(h)).toBe(state);
  await h.reload();
  expect(await h.close(pairs[1])).toEqual(first);
  expect(snapshot(h)).toBe(state);
});

it("continues an unfinished close after a lost settle reply without a second spend or new host reads", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  seedStaffing(h.db(), pairs[1]);
  const rpc = h.harness.sdk.callsTo.bind(h.harness.sdk);
  h.harness.sdk.stub("plugins.callRpc", vi.fn(async () => { throw new Error("reply lost"); }));
  expect(await h.close(pairs[1])).toMatchObject({ status: "held", message: expect.stringMatching(/^settle_pending:/), retryable: true });
  const authorized = h.record(pairs[1])!;
  expect(authorized).toMatchObject({ state: "authorized", closed_at: null });
  // Still fenced: the row is unresolved and the staffing receipt is untouched.
  expect(h.row(pairs[1])).toMatchObject({ phase: "unknown", childId: null });
  expect(h.receipt(pairs[1])).toMatchObject({ status: "unknown" });
  const reads = rpc("threads.get").length + rpc("threads.list").length;
  h.harness.sdk.stub("plugins.callRpc", vi.fn(async () => releasedReceipt(pairs[1])));
  expect(await h.close(pairs[1])).toMatchObject({ status: "closed" });
  expect(h.record(pairs[1])!.authorized_at).toBe(authorized.authorized_at);
  expect(rpc("threads.get").length + rpc("threads.list").length).toBe(reads);
  expect(h.row(pairs[1])).toMatchObject({ phase: "released", childId: pairs[1].childId });
  expect(h.receipt(pairs[1])).toMatchObject({ status: "started", threadId: pairs[1].childId, attachment: "pending" });
});

it.each([
  ["an attached reply", { status: "attached", threadId: pairs[0].childId }],
  ["a released reply for no child", { status: "released", threadId: null }],
  ["a released reply for another child", { status: "released", threadId: "thr_other" }],
  ["a released reply for another task", { status: "released", taskId: "task_other" }],
  ["a released reply for another Work Board project", { status: "released", workBoardProjectId: "other_tracker" }],
  ["a released reply for another bb project", { status: "released", bbProjectId: "proj_other" }],
])("keeps the pair fenced on %s from Work Board", async (_name, patch) => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  h.harness.sdk.stub("plugins.callRpc", async () => ({ ...releasedReceipt(pairs[0]), ...patch }));
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", message: expect.stringMatching(/^settle_pending:/) });
  expect(h.row(pairs[0])).toMatchObject({ phase: "unknown", childId: null });
  expect(h.record(pairs[0])).toMatchObject({ state: "authorized" });
});

it("keeps the fence when the local write fails after Work Board released, and finishes on replay across a restart", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  seedStaffing(h.db(), pairs[1]);
  h.db().exec(`CREATE TRIGGER block_release BEFORE UPDATE OF phase ON active_card_launches_v1 WHEN NEW.phase = 'released'
    BEGIN SELECT RAISE(ABORT, 'disk'); END;`);
  expect(await h.close(pairs[1])).toMatchObject({ status: "held", message: expect.stringMatching(/^local_pending:/) });
  expect(h.row(pairs[1])).toMatchObject({ phase: "unknown", childId: null });
  expect(h.receipt(pairs[1])).toMatchObject({ status: "unknown" });
  expect(h.record(pairs[1])).toMatchObject({ state: "authorized" });
  h.db().exec("DROP TRIGGER block_release");
  await h.reload();
  expect(await h.close(pairs[1])).toMatchObject({ status: "closed" });
  expect(h.row(pairs[1])).toMatchObject({ phase: "released", childId: pairs[1].childId });
  expect(h.receipt(pairs[1])).toMatchObject({ status: "started", attachment: "pending" });
});

it("rolls the release back as one unit when the staffing receipt cannot be recovered", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  seedStaffing(h.db(), pairs[1]);
  h.harness.sdk.stub("plugins.callRpc", async () => {
    // The receipt moves to another child between authorization and the local write.
    h.db().prepare("UPDATE staffing_receipts_v1 SET outcome = ? WHERE attempt_id = ?").run(
      JSON.stringify({ ...admitted, attemptId: pairs[1].attemptId, status: "started", threadId: "thr_other", attachment: "pending" }), pairs[1].attemptId);
    return releasedReceipt(pairs[1]);
  });
  expect(await h.close(pairs[1])).toMatchObject({ status: "held", message: expect.stringMatching(/^local_pending:/) });
  expect(h.row(pairs[1])).toMatchObject({ phase: "unknown", childId: null });
  expect(h.receipt(pairs[1])).toMatchObject({ threadId: "thr_other" });
});

it("never records the closed child as a staffed success, immediately or in recovery, and keeps historical rows", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  seedStaffing(h.db(), pairs[1]);
  const key = localIdOf(pairs[1]);
  h.db().prepare("INSERT INTO gate_staffed_experiment_v1 VALUES (?, ?, 'treatment', ?, 0, NULL, NULL)").run(key, PROJECT, pairs[1].cardKey);
  h.db().prepare("INSERT INTO gate_staffed_experiment_v1 VALUES ('staffing:historic', ?, 'control', 'EXA-1', 0, NULL, '2026-01-01T00:00:00.000Z')").run(PROJECT);
  // A real bound child waits in the same recovery pass, so the pass is known to have run before the closed one is checked.
  seedRow(h.db(), "staffing:witness", { task_id: "task_w", card_key: "EXA-8", phase: "child_confirmed", child_id: "thr_witness", child_at: "2026-01-02T10:00:00.000Z", reservation_id: "r-w" });
  h.db().prepare("INSERT INTO gate_staffed_experiment_v1 VALUES ('staffing:witness', ?, 'treatment', 'EXA-8', 0, NULL, NULL)").run(PROJECT);
  const events = () => h.db().prepare("SELECT COUNT(*) AS n FROM gate_experiment_events").get() as { n: number };
  const before = events().n;
  expect(await h.close(pairs[1])).toMatchObject({ status: "closed" });
  await h.reload();
  await vi.waitFor(() => expect(h.db().prepare("SELECT recordedAt FROM gate_staffed_experiment_v1 WHERE attempt_key = 'staffing:witness'").get()).toEqual({ recordedAt: expect.any(String) }));
  expect(events().n).toBe(before + 1);
  expect(h.db().prepare("SELECT recordedAt FROM gate_staffed_experiment_v1 WHERE attempt_key = ?").get(key)).toEqual({ recordedAt: null });
  expect(h.db().prepare("SELECT recordedAt FROM gate_staffed_experiment_v1 WHERE attempt_key = 'staffing:historic'").get()).toEqual({ recordedAt: "2026-01-01T00:00:00.000Z" });
});

it("still records the staffed success of an ordinary bound child after the change", async () => {
  const h = await setup();
  seedRow(h.db(), "staffing:ordinary-child", { task_id: "task_z", card_key: "EXA-7", phase: "child_confirmed", child_id: "thr_real", child_at: "2026-01-02T10:00:00.000Z", reservation_id: "r-z" });
  h.db().prepare("INSERT INTO gate_staffed_experiment_v1 VALUES ('staffing:ordinary-child', ?, 'treatment', 'EXA-7', 0, NULL, NULL)").run(PROJECT);
  await h.reload();
  await vi.waitFor(() => {
    expect(h.db().prepare("SELECT recordedAt FROM gate_staffed_experiment_v1 WHERE attempt_key = 'staffing:ordinary-child'").get()).toEqual({ recordedAt: expect.any(String) });
  });
});

it("creates no new launch, role attachment, spawn or no_start from a close", async () => {
  const h = await setup();
  for (const pair of pairs) seedPair(h.db(), pair);
  seedStaffing(h.db(), pairs[1]);
  for (const pair of pairs) await h.close(pair);
  expect(h.harness.sdk.callsTo("threads.spawn")).toEqual([]);
  const methods = (h.harness.sdk.callsTo("plugins.callRpc") as [{ method: string; input: { outcome: string } }][]).map(([call]) => [call.method, call.input.outcome]);
  expect(methods).toEqual(pairs.map(() => ["activeCards.settle.v1", "child_stopped"]));
  expect(h.db().prepare("SELECT COUNT(*) AS n FROM active_card_launches_v1 WHERE phase <> 'released'").get()).toEqual({ n: 0 });
  expect(h.db().prepare("SELECT COUNT(*) AS n FROM active_card_launches_v1").get()).toEqual({ n: 3 });
});

it("records a time nobody recorded as not-recorded and never stops on a missing time alone", async () => {
  const notRecorded = { at: null, source: "not-recorded" };
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  seedStaffing(h.db(), pairs[1]);
  expect(await h.close(pairs[1], { facts: { attachedAt: FACTS.attachedAt, finalMessageAt: { at: null, source: "not-recorded" } } })).toMatchObject({ status: "closed" });
  expect(JSON.parse(h.record(pairs[1])!.facts)).toEqual({ attachedAt: FACTS.attachedAt, finalMessageAt: notRecorded, detachedMissingAt: notRecorded });
  expect(JSON.parse(h.record(pairs[1])!.staffing)).toMatchObject({ dispatchClaimed: { at: DISPATCHED, source: "sg-ledger:dispatch-marker" },
    facts: { attachedAt: FACTS.attachedAt, finalMessageAt: notRecorded, detachedMissingAt: notRecorded } });
  // Every fact may be missing; the tuple and receipt checks still decide.
  const none = await setup();
  seedPair(none.db(), pairs[1]);
  seedStaffing(none.db(), pairs[1]);
  expect(await none.close(pairs[1], { facts: {} })).toMatchObject({ status: "closed" });
  expect(JSON.parse(none.record(pairs[1])!.facts)).toEqual({ attachedAt: notRecorded, finalMessageAt: notRecorded, detachedMissingAt: notRecorded });
  const broken = await setup();
  seedPair(broken.db(), pairs[1]);
  seedStaffing(broken.db(), pairs[1], { status: "unknown", message: "m" }, null);
  await refusal(broken.close(pairs[1], { facts: {} }), "conflict", "staffing_tuple_unverifiable");
  // A null time must say so, and a time without a source is not a fact.
  const bad = await setup();
  seedPair(bad.db(), pairs[1]);
  for (const facts of [{ attachedAt: { at: null, source: "wb-journal:title-attach" } }, { attachedAt: { at: FACTS.attachedAt.at } }, { attachedAt: { at: "yesterday", source: "x" } }]) {
    await expect(bad.close(pairs[1], { facts })).rejects.toBeTruthy();
  }
  // The other pairs need none.
  const other = await setup();
  seedPair(other.db(), pairs[0]);
  expect(await other.close(pairs[0], { facts: {} })).toMatchObject({ status: "closed" });
});

it("keeps the paired fence while an approved close is unfinished and rejects a replay that names another scope", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  h.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("reply lost"); });
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", retryable: true });
  // A later admission on the same task is refused by the existing unresolved gate, so the checked facts cannot change.
  const { createActiveCardLedger } = await import("./active-card-ledger");
  expect(createActiveCardLedger(h.db()).unresolved(taskOf(pairs[0]), "another-attempt")).toMatchObject({ attemptId: pairs[0].attemptId, phase: "unknown" });
  const state = snapshot(h);
  for (const patch of [{ bbProjectId: "proj_other" }, { parentThreadId: "thr_otherparent" }, { role: "reviewer" }, { operatorThreadId: "thr_other" },
    { childThreadId: pairs[1].childId }, { decisionRevision: 1 }]) {
    await expect(h.close(pairs[0], patch).then(result => result.status === "held" ? "held" : "ok", () => "rejected")).resolves.not.toBe("ok");
  }
  expect(snapshot(h)).toBe(state);
  expect(h.settleCalls()).toBe(1);
});

it("verifies without writing or settling, then closes, and reads a closed pair back as closed", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  seedStaffing(h.db(), pairs[1]);
  const state = snapshot(h);
  expect(await h.close(pairs[1], { phase: "verify" })).toEqual({ status: "verified", attemptId: pairs[1].attemptId, reservationId: pairs[1].reservationId, childThreadId: pairs[1].childId, dispatchAt: DISPATCHED });
  expect(snapshot(h)).toBe(state);
  expect(h.settleCalls()).toBe(0);
  expect(h.harness.sdk.callsTo("threads.get")).toHaveLength(2);
  expect(await h.close(pairs[1])).toMatchObject({ status: "closed" });
  expect(await h.close(pairs[1], { phase: "verify" })).toMatchObject({ status: "closed" });
  expect(h.settleCalls()).toBe(1);
});

it("runs every check on verify, with the same final or retryable answers and no write", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  seedRow(h.db(), "ordinary:other", { task_id: taskOf(pairs[0]), card_key: pairs[0].cardKey, phase: "dispatching" });
  await refusal(h.close(pairs[0], { phase: "verify" }), "conflict", "admission_active");
  h.db().prepare("DELETE FROM active_card_launches_v1 WHERE local_id = 'ordinary:other'").run();
  const state = snapshot(h);
  h.harness.sdk.stub("threads.get", async () => { throw new Error("host down"); });
  expect(await h.close(pairs[0], { phase: "verify" })).toMatchObject({ status: "held", retryable: true, message: expect.stringMatching(/^read_unavailable:/) });
  h.harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: pairs[0].childId, projectId: PROJECT }));
  await refusal(h.close(pairs[0], { phase: "verify" }), "conflict", "child_visible");
  expect(snapshot(h)).toBe(state);
  expect(h.settleCalls()).toBe(0);
});

it.each([["another parent", { parentThreadId: "thr_otherparent" }], ["another role", { role: "reviewer" }]])("refuses a close naming %s than the approval pinned", async (_name, patch) => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  const state = snapshot(h);
  await expect(h.close(pairs[0], patch)).rejects.toThrow("pair_not_allowed");
  expect(snapshot(h)).toBe(state);
});

it("leaves nothing settled, released or spent when the close re-check fails after a passed verify, and the same request then reuses one close", async () => {
  const cases: [string, (h: Awaited<ReturnType<typeof setup>>) => () => void, string, boolean][] = [
    ["another admission appears", h => { seedRow(h.db(), "ordinary:late", { task_id: taskOf(pairs[1]), card_key: pairs[1].cardKey, phase: "dispatching" }); return () => h.db().prepare("DELETE FROM active_card_launches_v1 WHERE local_id = 'ordinary:late'").run(); }, "admission_active", false],
    ["the child becomes visible", h => { h.harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: pairs[1].childId, projectId: PROJECT })); return () => h.harness.sdk.stub("threads.get", async () => { throw gone(); }); }, "child_visible", false],
    ["the host cannot be read", h => { h.harness.sdk.stub("threads.list", async () => { throw new Error("down"); }); return () => h.harness.sdk.stub("threads.list", async () => []); }, "read_unavailable", true],
    ["the receipt moves to another child", h => { h.db().prepare("UPDATE staffing_receipts_v1 SET outcome = ?").run(JSON.stringify({ ...admitted, attemptId: pairs[1].attemptId, status: "started", threadId: "thr_other", attachment: "pending" })); return () => seedStaffing(h.db(), pairs[1]); }, "staffing_child_mismatch", false],
  ];
  for (const [name, break_, reason, retryable] of cases) {
    const h = await setup();
    seedPair(h.db(), pairs[1]);
    seedStaffing(h.db(), pairs[1]);
    expect(await h.close(pairs[1], { phase: "verify" }), name).toMatchObject({ status: "verified" });
    const restore = break_(h);
    const before = snapshot(h);
    const failed = await h.close(pairs[1]);
    // 1-3: nothing settled or released, the approval is unspent, both fences held, and the exact reason is readable.
    expect(failed, name).toMatchObject({ status: "held", retryable, message: expect.stringMatching(new RegExp(`^${reason}:`)) });
    expect(snapshot(h), name).toBe(before);
    expect(h.settleCalls(), name).toBe(0);
    expect(h.record(pairs[1]), name).toBeUndefined();
    expect(h.row(pairs[1]), name).toMatchObject({ phase: "unknown", childId: null });
    const { createActiveCardLedger } = await import("./active-card-ledger");
    expect(createActiveCardLedger(h.db()).unresolved(taskOf(pairs[1]), "another-attempt"), name).toMatchObject({ attemptId: pairs[1].attemptId });
    // 4: the same request after the cause is gone makes exactly one close and one spend.
    restore();
    expect(await h.close(pairs[1]), name).toMatchObject({ status: "closed" });
    expect(h.settleCalls(), name).toBe(1);
    expect(h.db().prepare("SELECT COUNT(*) AS n FROM active_card_operator_close_v1").get(), name).toEqual({ n: 1 });
    expect(await h.close(pairs[1]), name).toMatchObject({ status: "closed" });
    expect(h.settleCalls(), name).toBe(1);
  }
});

it("refuses the exact stale state when another legitimate path settled the launch after the approval was spent, and releases nothing", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  h.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("reply lost"); });
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", retryable: true });
  // An ordinary resolution (or a later follow-up path) attaches or releases the launch with its own child.
  h.db().prepare("UPDATE active_card_launches_v1 SET phase = 'attached', child_id = 'thr_ordinary' WHERE attempt_id = ?").run(pairs[0].attemptId);
  const state = snapshot(h);
  const calls = h.settleCalls();
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^state_changed:/) });
  expect(snapshot(h)).toBe(state);
  expect(h.settleCalls()).toBe(calls);
  expect(h.row(pairs[0])).toMatchObject({ phase: "attached", childId: "thr_ordinary" });
});

it("leaves the ordinary reconcile path of a failed close untouched", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  seedRow(h.db(), "ordinary:late", { task_id: taskOf(pairs[0]), card_key: pairs[0].cardKey, phase: "dispatching" });
  const before = JSON.stringify(h.db().prepare("SELECT * FROM active_card_launches_v1 ORDER BY local_id").all());
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", retryable: false });
  // No parked record of this feature exists, so the ordinary reconcile sees exactly the rows it saw before.
  expect(JSON.stringify(h.db().prepare("SELECT * FROM active_card_launches_v1 ORDER BY local_id").all())).toBe(before);
  expect(h.db().prepare("SELECT COUNT(*) AS n FROM active_card_operator_close_v1").get()).toEqual({ n: 0 });
  const result = await h.harness.behavior.callRpc("activeCards.reconcile.v1", { attemptId: pairs[0].attemptId, reservationId: pairs[0].reservationId }, peer);
  expect(result).toMatchObject({ status: "held", reasonCode: "reconciliation_pending" });
  expect(h.row(pairs[0])).toMatchObject({ phase: "unknown", childId: null });
});

it("reads back the winner of a lost authorize race and refuses another operator or tracker, with no second record or call", async () => {
  const winners: Record<string, unknown>[] = [{}, { operator: "thr_winner" }, { work_board_project_id: "other_tracker" }, { parent_thread_id: "thr_otherparent" }];
  for (const [index, winner] of winners.entries()) {
    const h = await setup();
    seedPair(h.db(), pairs[0]);
    // A concurrent call writes its record while this call is still reading the host.
    let written = false;
    h.harness.sdk.stub("threads.list", async () => {
      if (!written) {
        written = true;
        const row = { attempt_id: pairs[0].attemptId, reservation_id: pairs[0].reservationId, local_id: localIdOf(pairs[0]), state: "authorized",
          decision_id: DECISION.decisionId, decision_revision: 2, option_id: DECISION.optionId, operator: OPERATOR, task_id: taskOf(pairs[0]),
          card_key: pairs[0].cardKey, work_board_project_id: "tracker", bb_project_id: PROJECT, parent_thread_id: PARENT, role: "executor",
          child_id: pairs[0].childId, facts: "{}", observed: "{}", staffing: null, authorized_at: "2026-01-02T03:00:09.000Z", dispatch_at: DISPATCHED, ...winner };
        h.db().prepare(`INSERT INTO active_card_operator_close_v1 (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
      }
      return [];
    });
    const result = await h.close(pairs[0]);
    if (index === 0) expect(result).toMatchObject({ status: "closed" });
    else expect(result).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^grant_spent:/) });
    expect(h.db().prepare("SELECT COUNT(*) AS n FROM active_card_operator_close_v1").get(), String(index)).toEqual({ n: 1 });
    expect(h.settleCalls(), String(index)).toBe(index === 0 ? 1 : 0);
    if (index > 0) expect(h.row(pairs[0])).toMatchObject({ phase: "unknown", childId: null });
  }
});

it("refuses the winner of a lost authorize race whose marker is not the one the same operator's request names, with no write or call, and still serves the exact winner", async () => {
  const MOVED = "2026-01-02T03:00:00.001Z";
  const winners: [string, Record<string, unknown>, boolean][] = [
    ["an exact authorized winner", {}, true],
    ["an authorized winner on another marker", { dispatch_at: MOVED }, false],
    ["a closed winner on another marker", { state: "closed", dispatch_at: MOVED, closed_at: "2026-01-02T03:00:10.000Z" }, false],
    ["an exact closed winner", { state: "closed", closed_at: "2026-01-02T03:00:10.000Z" }, true],
  ];
  for (const [name, winner, exact] of winners) {
    const h = await setup();
    seedPair(h.db(), pairs[0]);
    let written = false;
    let afterInsert = "";
    h.harness.sdk.stub("threads.list", async () => {
      if (!written) {
        written = true;
        const row = { attempt_id: pairs[0].attemptId, reservation_id: pairs[0].reservationId, local_id: localIdOf(pairs[0]), state: "authorized",
          decision_id: DECISION.decisionId, decision_revision: 2, option_id: DECISION.optionId, operator: OPERATOR, task_id: taskOf(pairs[0]),
          card_key: pairs[0].cardKey, work_board_project_id: "tracker", bb_project_id: PROJECT, parent_thread_id: PARENT, role: "executor",
          child_id: pairs[0].childId, facts: "{}", observed: "{}", staffing: null, authorized_at: "2026-01-02T03:00:09.000Z", dispatch_at: DISPATCHED, ...winner };
        h.db().prepare(`INSERT INTO active_card_operator_close_v1 (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
        afterInsert = snapshot(h);
      }
      return [];
    });
    const result = await h.close(pairs[0]);
    expect(h.db().prepare("SELECT COUNT(*) AS n FROM active_card_operator_close_v1").get(), name).toEqual({ n: 1 });
    if (exact) expect(result, name).toMatchObject({ status: "closed", dispatchAt: DISPATCHED });
    else {
      expect(result, name).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^binding_changed:/) });
      expect(snapshot(h), name).toBe(afterInsert);
      expect(h.settleCalls(), name).toBe(0);
      expect(h.row(pairs[0]), name).toMatchObject({ phase: "unknown", childId: null });
    }
  }
});

it("refuses a different operator or tracker on every replay, before and after the close finished, without a call or a write", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  h.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("reply lost"); });
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", retryable: true });
  const attempt = async () => {
    const state = snapshot(h);
    const calls = h.settleCalls();
    for (const phase of ["close", "verify"]) {
      expect(await h.close(pairs[0], { operatorThreadId: "thr_other", phase })).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^grant_spent:/) });
      // Another tracker, project, parent, role or task is not what the approval pinned.
      for (const patch of [{ workBoardProjectId: "other_tracker" }, { bbProjectId: "proj_other" }, { parentThreadId: "thr_otherparent" },
        { role: "reviewer" }, { taskId: "task_other" }]) {
        await expect(h.close(pairs[0], { ...patch, phase }), JSON.stringify(patch)).rejects.toThrow("pair_not_allowed");
      }
    }
    expect(snapshot(h)).toBe(state);
    expect(h.settleCalls()).toBe(calls);
  };
  await attempt();
  h.harness.sdk.stub("plugins.callRpc", async () => releasedReceipt(pairs[0]));
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed" });
  await attempt();
});

it.each([
  ["the admitted tuple", (db: Db) => db.prepare("UPDATE staffing_admitted_tuple_v1 SET receipt = ?").run(JSON.stringify({ ...admitted, catalogRevision: "catalog-changed" }))],
  ["the receipt", (db: Db) => db.prepare("UPDATE staffing_receipts_v1 SET outcome = ?").run(JSON.stringify({ attemptId: pairs[1].attemptId, status: "unknown", message: "A different message." }))],
  ["the receipt's binding digest", (db: Db) => db.prepare("UPDATE staffing_receipts_v1 SET bound_digest = '"+"b2".repeat(32)+"'").run()],
])("keeps the fence and calls nothing when %s changes after the approval was spent", async (_name, change) => {
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  seedStaffing(h.db(), pairs[1]);
  h.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("reply lost"); });
  expect(await h.close(pairs[1])).toMatchObject({ status: "held", retryable: true });
  const calls = h.settleCalls();
  change(h.db());
  const state = snapshot(h);
  expect(await h.close(pairs[1])).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^staffing_evidence_changed:/) });
  expect(snapshot(h)).toBe(state);
  expect(h.settleCalls()).toBe(calls);
  expect(h.row(pairs[1])).toMatchObject({ phase: "unknown", childId: null });
});

it.each([
  ["the admitted tuple", (db: Db) => db.prepare("UPDATE staffing_admitted_tuple_v1 SET receipt = ?").run(JSON.stringify({ ...admitted, catalogRevision: "catalog-changed" }))],
  ["the receipt", (db: Db) => db.prepare("UPDATE staffing_receipts_v1 SET outcome = ?").run(JSON.stringify({ attemptId: pairs[1].attemptId, status: "unknown", message: "A different message." }))],
])("releases and publishes nothing when %s changes while the settle is in flight", async (_name, change) => {
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  seedStaffing(h.db(), pairs[1]);
  h.harness.sdk.stub("plugins.callRpc", async () => { change(h.db()); return releasedReceipt(pairs[1]); });
  expect(await h.close(pairs[1])).toMatchObject({ status: "held", message: expect.stringMatching(/^local_pending:/) });
  expect(h.row(pairs[1])).toMatchObject({ phase: "unknown", childId: null });
  expect(h.receipt(pairs[1])).toMatchObject({ status: "unknown" });
  expect(h.record(pairs[1])).toMatchObject({ state: "authorized" });
});

it("refuses a foreign receipt and a started receipt that differs from the original tuple, at verify and close", async () => {
  const cases: [string, object, string][] = [
    ["a receipt naming another attempt", { attemptId: "attempt-other", status: "unknown", message: "m" }, "staffing_receipt_foreign"],
    ["a started receipt with other admitted fields", { ...admitted, actual: { ...admitted.actual, modelId: "other-model" }, status: "started", threadId: pairs[1].childId, attachment: "pending" }, "staffing_receipt_mismatch"],
    ["a started receipt with another fallback", { ...admitted, fallbackReason: "other", status: "started", threadId: pairs[1].childId, attachment: "pending" }, "staffing_receipt_mismatch"],
  ];
  for (const [name, receipt, reason] of cases) {
    const h = await setup();
    seedPair(h.db(), pairs[1]);
    seedStaffing(h.db(), pairs[1]);
    h.db().prepare("UPDATE staffing_receipts_v1 SET outcome = ?").run(JSON.stringify({ attemptId: pairs[1].attemptId, ...receipt }));
    const state = snapshot(h);
    for (const phase of ["verify", "close"]) {
      expect(await h.close(pairs[1], { phase }), name).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(new RegExp(`^${reason}:`)) });
    }
    expect(snapshot(h), name).toBe(state);
    expect(h.settleCalls(), name).toBe(0);
  }
});

it("keeps the staffed success of an ordinary resolution that won over an unfinished approval, and none for a finished close", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  seedStaffing(h.db(), pairs[1]);
  h.db().prepare("INSERT INTO gate_staffed_experiment_v1 VALUES (?, ?, 'treatment', ?, 0, NULL, NULL)").run(localIdOf(pairs[1]), PROJECT, pairs[1].cardKey);
  h.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("reply lost"); });
  expect(await h.close(pairs[1])).toMatchObject({ status: "held", retryable: true });
  expect(h.record(pairs[1])).toMatchObject({ state: "authorized" });
  // A genuine ordinary resolution binds a child and confirms the launch.
  h.db().prepare("UPDATE active_card_launches_v1 SET phase = 'child_confirmed', child_id = 'thr_ordinarychild', child_at = ? WHERE attempt_id = ?")
    .run("2026-01-02T10:00:00.000Z", pairs[1].attemptId);
  await h.reload();
  await vi.waitFor(() => expect(h.db().prepare("SELECT recordedAt FROM gate_staffed_experiment_v1 WHERE attempt_key = ?").get(localIdOf(pairs[1]))).toEqual({ recordedAt: expect.any(String) }));
});

it.each([
  ["no approval installed", (db: Db) => { db.prepare("DELETE FROM active_card_operator_grant_pair_v1").run(); db.prepare("DELETE FROM active_card_operator_grant_v1").run(); }],
  ["an approval without this attempt", (db: Db) => { db.prepare("DELETE FROM active_card_operator_grant_pair_v1 WHERE attempt_id = ?").run(pairs[0].attemptId); }],
])("keeps the operation off with %s", async (_name, change) => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  change(h.db());
  const state = snapshot(h);
  await expect(h.close(pairs[0])).rejects.toThrow("pair_not_allowed");
  await expect(h.close(pairs[0], { phase: "verify" })).rejects.toThrow("pair_not_allowed");
  expect(snapshot(h)).toBe(state);
  expect(h.harness.sdk.callsTo("threads.get")).toHaveLength(0);
  expect(h.settleCalls()).toBe(0);
});

it.each([
  ["another decision", { decisionId: "decision-example-9" }],
  ["another revision", { decisionRevision: 3 }],
  ["another option", { optionId: "option-example-9" }],
  ["another task", { taskId: "task_forged" }],
  ["another tracker", { workBoardProjectId: "forged_tracker" }],
  ["another project", { bbProjectId: "proj_forged" }],
  ["another parent", { parentThreadId: "thr_forgedparent" }],
  ["another role", { role: "forged" }],
])("rejects a forged request naming %s before any read", async (_name, patch) => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  const state = snapshot(h);
  await expect(h.close(pairs[0], patch)).rejects.toThrow("pair_not_allowed");
  expect(snapshot(h)).toBe(state);
  expect(h.harness.sdk.callsTo("threads.get")).toHaveLength(0);
});

it("holds a launch row that is not the one the approval pinned", async () => {
  for (const fields of [{ request_digest: "digest-forged" }]) {
    const h = await setup();
    seedPair(h.db(), pairs[0], fields);
    await refusal(h.close(pairs[0]), "conflict", "binding_changed");
    expect(h.settleCalls()).toBe(0);
  }
});

const install = (h: Awaited<ReturnType<typeof setup>>, patch: Record<string, unknown> = {}, caller: unknown = peer) =>
  h.harness.behavior.callRpc("activeCards.operatorCloseGrant.v1", { ...DECISION, operatorThreadId: "thr_manager",
    pairs: pairs.map(pair => ({ taskKey: pair.cardKey, attemptId: pair.attemptId, reservationId: pair.reservationId, childThreadId: pair.childId,
      workBoardProjectId: "tracker" })), ...patch }, caller as never) as Promise<{ status: string; pairs?: number; message?: string }>;

it("installs the approval once from the ledger's own rows, Work Board only, and then a close runs on it", async () => {
  const h = await setup();
  h.db().prepare("DELETE FROM active_card_operator_grant_pair_v1").run();
  h.db().prepare("DELETE FROM active_card_operator_grant_v1").run();
  for (const pair of pairs) seedPair(h.db(), pair);
  seedStaffing(h.db(), pairs[1]);
  await expect(install(h, {}, { experimental_caller: { kind: "client" } })).rejects.toThrow("requires Work Board");
  await expect(install(h, {}, { experimental_caller: { kind: "plugin", pluginId: "agent-board" } })).rejects.toThrow("requires Work Board");
  expect(h.db().prepare("SELECT COUNT(*) AS n FROM active_card_operator_grant_v1").get()).toEqual({ n: 0 });
  expect(await install(h)).toEqual({ status: "installed", pairs: 3 });
  const pinned = h.db().prepare("SELECT task_key AS key, task_id AS task, bb_project_id AS bb, parent_thread_id AS parent, role, local_id AS local, request_digest AS digest, staffing FROM active_card_operator_grant_pair_v1 ORDER BY rowid").all();
  expect(pinned).toEqual(pairs.map(pair => ({ key: pair.cardKey, task: taskOf(pair), bb: PROJECT, parent: PARENT, role: "executor", local: localIdOf(pair),
    digest: `digest-${localIdOf(pair)}`, staffing: pair.staffing ? 1 : 0 })));
  expect(h.db().prepare("SELECT installed_by AS by FROM active_card_operator_grant_v1").get()).toEqual({ by: "thr_manager" });
  // Identical install reads back as present and writes nothing; anything else changes nothing.
  const state = snapshot(h);
  const grantRows = () => JSON.stringify([h.db().prepare("SELECT * FROM active_card_operator_grant_v1").all(), h.db().prepare("SELECT * FROM active_card_operator_grant_pair_v1").all()]);
  const before = grantRows();
  expect(await install(h, { operatorThreadId: "thr_other" })).toEqual({ status: "present", pairs: 3 });
  for (const patch of [{ decisionId: "decision-example-9" }, { optionId: "option-example-9" }, { pairs: [{ taskKey: pairs[0].cardKey, attemptId: pairs[0].attemptId,
    reservationId: pairs[0].reservationId, childThreadId: pairs[0].childId, workBoardProjectId: "tracker" }] }]) {
    expect(await install(h, patch)).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^grant_exists:/) });
  }
  expect(grantRows()).toBe(before);
  expect(snapshot(h)).toBe(state);
  for (const pair of pairs) expect(await h.close(pair)).toMatchObject({ status: "closed" });
});

it("reads an identical install back as present after any or all closes, and still refuses a different one", async () => {
  const h = await setup();
  h.db().prepare("DELETE FROM active_card_operator_grant_pair_v1").run();
  h.db().prepare("DELETE FROM active_card_operator_grant_v1").run();
  for (const pair of pairs) seedPair(h.db(), pair);
  seedStaffing(h.db(), pairs[1]);
  expect(await install(h)).toEqual({ status: "installed", pairs: 3 });
  const grantRows = () => JSON.stringify([h.db().prepare("SELECT * FROM active_card_operator_grant_v1").all(), h.db().prepare("SELECT * FROM active_card_operator_grant_pair_v1").all()]);
  const before = grantRows();
  const different = [{ decisionId: "decision-example-9" }, { optionId: "option-example-9" }, { decisionRevision: 3 },
    { pairs: [{ taskKey: pairs[0].cardKey, attemptId: pairs[0].attemptId, reservationId: pairs[0].reservationId, childThreadId: pairs[0].childId, workBoardProjectId: "tracker" }] },
    { pairs: pairs.map(pair => ({ taskKey: pair.cardKey, attemptId: pair.attemptId, reservationId: pair.reservationId, childThreadId: pair.childId, workBoardProjectId: "other_tracker" })) }];
  for (const stage of ["none", "one", "all"]) {
    if (stage === "one") expect(await h.close(pairs[0])).toMatchObject({ status: "closed" });
    if (stage === "all") for (const pair of pairs.slice(1)) expect(await h.close(pair)).toMatchObject({ status: "closed" });
    const state = snapshot(h);
    expect(await install(h), stage).toEqual({ status: "present", pairs: 3 });
    expect(await install(h, { operatorThreadId: "thr_other" }), stage).toEqual({ status: "present", pairs: 3 });
    expect(await install(h, { pairs: [...pairs].reverse().map(pair => ({ taskKey: pair.cardKey, attemptId: pair.attemptId, reservationId: pair.reservationId,
      childThreadId: pair.childId, workBoardProjectId: "tracker" })) }), stage).toEqual({ status: "present", pairs: 3 });
    for (const patch of different) {
      expect(await install(h, patch), stage).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^grant_exists:/) });
    }
    expect(snapshot(h), stage).toBe(state);
    expect(grantRows(), stage).toBe(before);
  }
  expect(h.db().prepare("SELECT phase FROM active_card_launches_v1 WHERE phase <> 'released'").all()).toEqual([]);
});

it.each([
  ["a missing launch row", (db: Db) => db.prepare("DELETE FROM active_card_launches_v1 WHERE attempt_id = ?").run(pairs[0].attemptId), "row_missing"],
  ["a launch with a child", (db: Db) => db.prepare("UPDATE active_card_launches_v1 SET child_id = 'thr_x', phase = 'child_confirmed' WHERE attempt_id = ?").run(pairs[0].attemptId), "state_changed"],
  ["a launch that is not unknown", (db: Db) => db.prepare("UPDATE active_card_launches_v1 SET phase = 'released' WHERE attempt_id = ?").run(pairs[0].attemptId), "state_changed"],
  ["a staffing v2 launch", (db: Db) => db.prepare("UPDATE active_card_launches_v1 SET local_id = ? WHERE attempt_id = ?").run(`staffing-v2:${pairs[0].attemptId}`, pairs[0].attemptId), "row_kind"],
  ["another card key", (db: Db) => db.prepare("UPDATE active_card_launches_v1 SET card_key = 'EXA-0' WHERE attempt_id = ?").run(pairs[0].attemptId), "row_missing"],
])("refuses to install over %s and writes nothing", async (_name, change, reason) => {
  const h = await setup();
  h.db().prepare("DELETE FROM active_card_operator_grant_pair_v1").run();
  h.db().prepare("DELETE FROM active_card_operator_grant_v1").run();
  for (const pair of pairs) seedPair(h.db(), pair);
  change(h.db());
  expect(await install(h)).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(new RegExp(`^${reason}:`)) });
  expect(h.db().prepare("SELECT COUNT(*) AS n FROM active_card_operator_grant_v1").get()).toEqual({ n: 0 });
  expect(h.db().prepare("SELECT COUNT(*) AS n FROM active_card_operator_grant_pair_v1").get()).toEqual({ n: 0 });
});

it("refuses an approval with a repeated attempt, two staffing launches or more than three pairs", async () => {
  const h = await setup();
  h.db().prepare("DELETE FROM active_card_operator_grant_pair_v1").run();
  h.db().prepare("DELETE FROM active_card_operator_grant_v1").run();
  seedPair(h.db(), pairs[0]);
  seedPair(h.db(), pairs[1]);
  const one = { taskKey: pairs[0].cardKey, attemptId: pairs[0].attemptId, reservationId: pairs[0].reservationId, childThreadId: pairs[0].childId, workBoardProjectId: "tracker" };
  expect(await install(h, { pairs: [one, one] })).toMatchObject({ status: "held", message: expect.stringMatching(/^grant_invalid:/) });
  await expect(install(h, { pairs: [one, one, one, one] })).rejects.toBeTruthy();
  await expect(install(h, { pairs: [] })).rejects.toBeTruthy();
  await expect(install(h, { extra: true })).rejects.toBeTruthy();
  expect(h.db().prepare("SELECT COUNT(*) AS n FROM active_card_operator_grant_v1").get()).toEqual({ n: 0 });
});

it("projects the staffing audit with separate labelled times, honest limits and no raw record content", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  seedStaffing(h.db(), pairs[1]);
  seedSpawnError(h.db(), { operation: "dispatch", reason: "card_policy_unverified", card: null, timestamp: "2026-01-02T03:00:06.000Z" });
  expect(await h.close(pairs[1])).toMatchObject({ status: "closed" });
  const audit = JSON.parse(h.record(pairs[1])!.staffing);
  expect(Object.keys(audit).sort()).toEqual(["action", "attachment", "dispatchClaimed", "dispatchFailedAt", "facts", "limits", "note", "previous", "receiptDigest", "sameParentDispatchFailure", "threadCreatedAt", "tupleDigest"]);
  expect(audit.dispatchFailedAt).toEqual({ at: SPAWN_ERROR, matched: 1, source: "sg-events:spawn-error-corroborating" });
  expect(audit.threadCreatedAt).toEqual({ at: null, source: "not-recorded" });
  expect(audit.sameParentDispatchFailure).toEqual({ at: "2026-01-02T03:00:06.000Z", matched: 1, source: "sg-events:same-parent-dispatch-failure-unmatched" });
  expect(audit.facts).toEqual(FACTS);
  expect(audit.dispatchClaimed).toEqual({ at: DISPATCHED, source: "sg-ledger:dispatch-marker", note: expect.stringContaining("not thread creation") });
  expect(audit.limits).toMatch(/creation time .* not recorded/);
  expect(audit.limits).toMatch(/completed turn is kept/);
  expect(audit.note).toContain(OPERATOR);
  // The audit holds digests and labelled times, never the tuple's model or the receipt text.
  const raw = JSON.stringify(h.record(pairs[1]));
  for (const secret of [admitted.actual.modelId, admitted.catalogRevision, "The launch may have started."]) expect(raw).not.toContain(secret);
  expect(audit.tupleDigest).toMatch(/^[0-9a-f]{64}$/);
  expect(audit.receiptDigest).toMatch(/^[0-9a-f]{64}$/);
});

it("reads the spawn error from Spawn Gate's own events, marks it not-recorded when none corroborates, and never stops on it", async () => {
  const none: [string, Record<string, unknown> | null][] = [
    ["no event", null],
    ["an event before the dispatch marker", { timestamp: "2026-01-02T02:59:59.000Z" }],
    ["an event long after the dispatch marker", { timestamp: "2026-01-02T03:06:00.000Z" }],
    ["another parent", { parentThreadId: "thr_otherparent" }],
    ["another project", { projectId: "proj_other" }],
    ["another card", { card: "EXA-99" }],
    ["another reason", { reason: "builder_error" }],
    ["another operation", { operation: "dry-run" }],
  ];
  for (const [name, event] of none) {
    const h = await setup();
    seedPair(h.db(), pairs[1]);
    seedStaffing(h.db(), pairs[1]);
    h.db().prepare("DELETE FROM gate_refusal_events").run();
    if (event) seedSpawnError(h.db(), event);
    expect(await h.close(pairs[1]), name).toMatchObject({ status: "closed" });
    const audit = JSON.parse(h.record(pairs[1])!.staffing);
    expect(audit.dispatchFailedAt, name).toEqual({ at: null, matched: 0, source: "not-recorded" });
    expect(audit.sameParentDispatchFailure, name).toEqual({ at: null, matched: 0, source: "not-recorded" });
  }
  // An event without a card still corroborates by project, parent and time; several are counted, the earliest is kept.
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  seedStaffing(h.db(), pairs[1]);
  h.db().prepare("DELETE FROM gate_refusal_events").run();
  seedSpawnError(h.db(), { card: null, timestamp: "2026-01-02T03:00:05.000Z" });
  seedSpawnError(h.db(), { card: null });
  expect(await h.close(pairs[1])).toMatchObject({ status: "closed" });
  expect(JSON.parse(h.record(pairs[1])!.staffing).dispatchFailedAt).toEqual({ at: SPAWN_ERROR, matched: 2, source: "sg-events:spawn-error-corroborating" });
});

it("blocks an ordinary bind of the launch while an approved close is unfinished, and never after an unspent failure", async () => {
  const { createActiveCardLedger } = await import("./active-card-ledger");
  // An unspent failure leaves no record, so a genuine ordinary resolution still binds its own child.
  const failed = await setup();
  seedPair(failed.db(), pairs[0]);
  seedRow(failed.db(), "ordinary:late", { task_id: taskOf(pairs[0]), card_key: pairs[0].cardKey, phase: "dispatching" });
  expect(await failed.close(pairs[0])).toMatchObject({ status: "held", retryable: false });
  expect(failed.record(pairs[0])).toBeUndefined();
  expect(createActiveCardLedger(failed.db()).recordChild(localIdOf(pairs[0]), "thr_ordinarychild")).toBe(true);
  expect(failed.row(pairs[0])).toMatchObject({ phase: "child_confirmed", childId: "thr_ordinarychild" });
  // While the approval is spent and unfinished, Work Board may already have released: no ordinary bind may split the two.
  const spent = await setup();
  seedPair(spent.db(), pairs[0]);
  spent.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("reply lost"); });
  expect(await spent.close(pairs[0])).toMatchObject({ status: "held", retryable: true });
  expect(createActiveCardLedger(spent.db()).recordChild(localIdOf(pairs[0]), "thr_ordinarychild")).toBe(false);
  expect(spent.row(pairs[0])).toMatchObject({ phase: "unknown", childId: null });
  // A bind that lands while the settle is in flight is refused too, so the release still finds the row it authorized.
  const inflight = await setup();
  seedPair(inflight.db(), pairs[0]);
  let bound = true;
  inflight.harness.sdk.stub("plugins.callRpc", async () => {
    bound = createActiveCardLedger(inflight.db()).recordChild(localIdOf(pairs[0]), "thr_ordinarychild");
    return releasedReceipt(pairs[0]);
  });
  expect(await inflight.close(pairs[0])).toMatchObject({ status: "closed" });
  expect(bound).toBe(false);
  expect(inflight.row(pairs[0])).toMatchObject({ phase: "released", childId: pairs[0].childId });
});

it("recognizes a start the unresolved gate refused before any reserve call, in the same activation, and still holds one that may be reserving", async () => {
  const { createActiveCardLedger } = await import("./active-card-ledger");
  const arrange = async () => {
    const h = await setup();
    seedPair(h.db(), pairs[0]);
    seedRow(h.db(), "ordinary:stub", { task_id: taskOf(pairs[0]), card_key: pairs[0].cardKey, phase: "reserve_pending", dispatch_at: null });
    return { h, ledger: createActiveCardLedger(h.db()) };
  };
  // Never passed the gate and refused by it: definitely unsubmitted, so the close is not held.
  const refused = await arrange();
  await refusal(refused.h.close(pairs[0]), "conflict", "reserve_in_flight");
  expect(refused.ledger.unresolved(taskOf(pairs[0]), "ordinary:stub")).toMatchObject({ attemptId: pairs[0].attemptId });
  expect(refused.ledger.refusedBeforeReserve("ordinary:stub")).toBe(true);
  expect(await refused.h.close(pairs[0])).toMatchObject({ status: "closed" });
  // It passed the gate, so a reserve call may be in flight; a later refusal of the same local ID (a concurrent start that
  // reuses it) never marks it, in either order, and the close holds.
  const passed = await arrange();
  expect(passed.ledger.unresolved("task_elsewhere", "ordinary:stub")).toBeUndefined();
  expect(passed.ledger.unresolved(taskOf(pairs[0]), "ordinary:stub")).toMatchObject({ attemptId: pairs[0].attemptId });
  expect(passed.ledger.refusedBeforeReserve("ordinary:stub")).toBe(false);
  await refusal(passed.h.close(pairs[0]), "conflict", "reserve_in_flight");
  const reordered = await arrange();
  expect(reordered.ledger.unresolved(taskOf(pairs[0]), "ordinary:stub")).toBeDefined();
  expect(reordered.ledger.unresolved("task_elsewhere", "ordinary:stub")).toBeUndefined();
  expect(reordered.ledger.refusedBeforeReserve("ordinary:stub")).toBe(false);
  await refusal(reordered.h.close(pairs[0]), "conflict", "reserve_in_flight");
  // A mark never covers a row with anything written to it.
  const written = await arrange();
  written.ledger.unresolved(taskOf(pairs[0]), "ordinary:stub");
  written.h.db().prepare("UPDATE active_card_launches_v1 SET reservation_id = 'r-sent' WHERE local_id = 'ordinary:stub'").run();
  await refusal(written.h.close(pairs[0]), "conflict", "reserve_in_flight");
});

it.each([
  ["the admitted tuple", (db: Db) => db.prepare("UPDATE staffing_admitted_tuple_v1 SET receipt = ?").run(JSON.stringify({ ...admitted, catalogRevision: "catalog-replaced" }))],
  ["the receipt", (db: Db) => db.prepare("UPDATE staffing_receipts_v1 SET outcome = ?").run(JSON.stringify({ attemptId: pairs[1].attemptId, status: "unknown", message: "A replaced receipt." }))],
])("writes and settles nothing when a schema-valid replacement of %s lands during the host reads", async (_name, replace) => {
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  seedStaffing(h.db(), pairs[1]);
  // The replacement is itself schema-valid, so only the comparison with what was read first can catch it.
  let replaced = false;
  h.harness.sdk.stub("threads.list", async () => { if (!replaced) { replaced = true; replace(h.db()); } return []; });
  const before = snapshot(h);
  expect(await h.close(pairs[1])).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^staffing_evidence_changed:/) });
  expect(snapshot(h)).not.toBe(before);
  expect(h.db().prepare("SELECT COUNT(*) AS n FROM active_card_operator_close_v1").get()).toEqual({ n: 0 });
  expect(h.record(pairs[1])).toBeUndefined();
  expect(h.settleCalls()).toBe(0);
  expect(h.row(pairs[1])).toMatchObject({ phase: "unknown", childId: null });
});

it("keeps an already started same-child receipt untouched and audits its actual attachment, never as a recovery", async () => {
  for (const attachment of ["confirmed", "pending", "unconfirmed"]) {
    const h = await setup();
    seedPair(h.db(), pairs[1]);
    seedStaffing(h.db(), pairs[1], { ...admitted, status: "started", threadId: pairs[1].childId, attachment });
    const raw = () => JSON.stringify(h.db().prepare("SELECT * FROM staffing_receipts_v1").all());
    const before = raw();
    expect(await h.close(pairs[1])).toMatchObject({ status: "closed" });
    expect(raw(), attachment).toBe(before);
    const audit = JSON.parse(h.record(pairs[1])!.staffing);
    expect(audit, attachment).toMatchObject({ action: "keep_started_receipt", attachment, previous: "started" });
    expect(audit.note).toMatch(/kept as it was, not recovered/);
  }
  const recovered = await setup();
  seedPair(recovered.db(), pairs[1]);
  seedStaffing(recovered.db(), pairs[1]);
  expect(await recovered.close(pairs[1])).toMatchObject({ status: "closed" });
  expect(JSON.parse(recovered.record(pairs[1])!.staffing)).toMatchObject({ action: "recover_started_receipt", attachment: "pending", previous: "unknown",
    note: expect.stringContaining("Receipt recovered") });
});

const TOKEN = "b".repeat(64);
const ORDINARY = "thr_ordinarychild";
// Work Board's branded refusal, produced after every earlier callback of the attempt finished and none released it.
const heldReply = { status: "held", reasonCode: "scope_mismatch", message: "close_refused: the host read failed", retryable: true };
// An ordinary refusal that returns before that chain: it says nothing about earlier callbacks.
const plainHeld = { status: "held", reasonCode: "attempt_conflict", message: "ordinary refusal", retryable: false };
const refusalError = (code: string) => Object.assign(new Error(`refused ${code}`), { code });
/** An ordinary child of the launch exists on the host, with the first request an ordinary reconcile matches by token and marker. */
function ordinaryChildOnHost(h: Awaited<ReturnType<typeof setup>>, settle: (input: { outcome: string }) => unknown) {
  const child = makeThreadResponse({ id: ORDINARY, projectId: PROJECT, parentThreadId: PARENT, createdAt: Date.parse(DISPATCHED) + 1_000 });
  h.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => { if (threadId === ORDINARY) return child; throw gone(); });
  h.harness.sdk.stub("threads.list", async (arg: { threadIds?: string[]; archived?: boolean }) => arg.threadIds ? [] : arg.archived ? [] : [child]);
  h.harness.sdk.stub("threads.events.list", async () => [{ data: { input: [{ type: "text", text: `Brief\nagent-admission v1 token=${TOKEN}\nspawn-gate-attempt marker` }] } }]);
  h.harness.sdk.stub("plugins.callRpc", async ({ input }: { input: { outcome: string } }) => settle(input));
}
const attachedReceipt = (pair: Pair) => ({ ...releasedReceipt(pair, ORDINARY), status: "attached" });
const reconcile = (h: Awaited<ReturnType<typeof setup>>, pair: Pair) =>
  h.harness.behavior.callRpc("activeCards.reconcile.v1", { attemptId: pair.attemptId, reservationId: pair.reservationId }, peer as never) as Promise<{ status: string; threadId?: string }>;

it.each([
  ["a strictly parsed close_refused held reply", () => heldReply],
])("opens the ordinary path again after %s, which proves nothing was released, and lets a real reconcile bind the ordinary child", async (_name, answer) => {
  const h = await setup();
  seedPair(h.db(), pairs[0], { token_digest: digest(TOKEN), marker: "spawn-gate-attempt marker" });
  let refusedOnce = false;
  ordinaryChildOnHost(h, input => {
    if (input.outcome === "child_stopped" && !refusedOnce) { refusedOnce = true; return (answer as () => unknown)(); }
    return attachedReceipt(pairs[0]);
  });
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", retryable: true, message: expect.stringMatching(/^settle_pending: Work Board (refused|held)/) });
  expect(h.record(pairs[0])).toMatchObject({ state: "refused", closed_at: null });
  expect(h.row(pairs[0])).toMatchObject({ phase: "unknown", childId: null });
  // The ordinary path finds and binds the exact ordinary child, through the real reconcile method.
  expect(await reconcile(h, pairs[0])).toMatchObject({ status: "attached", threadId: ORDINARY });
  expect(h.row(pairs[0])).toMatchObject({ phase: "attached", childId: ORDINARY });
  // The approval's own replay now meets the exact stale state: nothing is called or released.
  const calls = h.settleCalls();
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^state_changed:/) });
  expect(h.settleCalls()).toBe(calls);
  expect(h.record(pairs[0])).toMatchObject({ state: "refused" });
});

it("resumes the same close after an explicit refusal and guards ordinary binds again until it finishes", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  let calls = 0;
  h.harness.sdk.stub("plugins.callRpc", async () => { if (++calls === 1) return heldReply; return releasedReceipt(pairs[0]); });
  expect(await h.close(pairs[0])).toMatchObject({ status: "held" });
  expect(h.record(pairs[0])).toMatchObject({ state: "refused" });
  const authorizedAt = h.record(pairs[0])!.authorized_at;
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed" });
  expect(h.record(pairs[0])).toMatchObject({ state: "closed", authorized_at: authorizedAt });
  expect(h.db().prepare("SELECT COUNT(*) AS n FROM active_card_operator_close_v1").get()).toEqual({ n: 1 });
  expect(calls).toBe(2);
});

it.each([
  ["a generic error", () => { throw new Error("socket hang up"); }],
  ["a timeout", () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError", code: "timeout" }); }],
  ["an abort", () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); }],
  ["a handler error", () => { throw refusalError("handler_error"); }],
  ["a thrown conflict refusal", () => { throw refusalError("conflict"); }],
  ["a thrown forbidden refusal", () => { throw refusalError("forbidden"); }],
  ["a thrown invalid refusal", () => { throw refusalError("invalid"); }],
  ["a malformed held reply", () => ({ status: "held", reasonCode: "attempt_conflict", message: "m", retryable: false, extra: true })],
  ["a held reply without its reason", () => ({ status: "held", message: "m" })],
  ["an unexpected status", () => ({ status: "attached", threadId: pairs[0].childId })],
  ["a released receipt for another child", () => ({ ...releasedReceipt(pairs[0]), threadId: "thr_other" })],
])("keeps the ordinary path fenced after %s, across a restart, because Work Board may have committed", async (_name, answer) => {
  const h = await setup();
  seedPair(h.db(), pairs[0], { token_digest: digest(TOKEN), marker: "spawn-gate-attempt marker" });
  ordinaryChildOnHost(h, () => (answer as () => unknown)());
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", retryable: true, message: expect.stringMatching(/^settle_pending: Work Board has not/) });
  expect(h.record(pairs[0])).toMatchObject({ state: "authorized" });
  await h.reload();
  ordinaryChildOnHost(h, () => { throw new Error("must not settle an ordinary bind"); });
  // The ordinary reconcile finds the child but the ledger refuses the bind, so nothing is settled for it.
  expect(await reconcile(h, pairs[0])).toMatchObject({ status: "held", reasonCode: "reconciliation_pending" });
  expect(h.row(pairs[0])).toMatchObject({ phase: "unknown", childId: null });
  expect(h.record(pairs[0])).toMatchObject({ state: "authorized" });
  // Only the same close resolves it, by replaying the idempotent settle.
  h.harness.sdk.stub("plugins.callRpc", async () => releasedReceipt(pairs[0]));
  h.harness.sdk.stub("threads.get", async () => { throw gone(); });
  h.harness.sdk.stub("threads.list", async () => []);
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed" });
});

it("returns the exact dispatch marker, requires it on close, and refuses a missing or different marker with nothing written", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  const { expectedDispatchAt: _drop, ...withoutMarker } = request(pairs[0]);
  const rpc = (input: object) => h.harness.behavior.callRpc("activeCards.operatorClose.v1", input as never, peer as never) as Promise<{ status: string; dispatchAt?: string; message?: string }>;
  // verify may omit it and gets the ledger's marker back; close without it is a schema violation.
  expect(await rpc({ ...withoutMarker, phase: "verify" })).toMatchObject({ status: "verified", dispatchAt: DISPATCHED });
  await expect(rpc({ ...withoutMarker, phase: "close" })).rejects.toBeTruthy();
  const state = snapshot(h);
  for (const phase of ["verify", "close"]) {
    expect(await h.close(pairs[0], { phase, expectedDispatchAt: "2026-01-02T03:00:00.001Z" })).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^binding_changed:/) });
  }
  expect(snapshot(h)).toBe(state);
  expect(h.settleCalls()).toBe(0);
  // A spent approval compares the marker too, unfinished and finished.
  h.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("reply lost"); });
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", retryable: true });
  expect(await h.close(pairs[0], { expectedDispatchAt: "2026-01-02T03:00:00.001Z" })).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^binding_changed:/) });
  h.harness.sdk.stub("plugins.callRpc", async () => releasedReceipt(pairs[0]));
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed", dispatchAt: DISPATCHED });
  expect(await h.close(pairs[0], { phase: "verify" })).toMatchObject({ status: "closed", dispatchAt: DISPATCHED });
  expect(await h.close(pairs[0], { expectedDispatchAt: "2026-01-02T03:00:00.001Z" })).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^binding_changed:/) });
});

it("stops with a final held when the ledger has no dispatch marker", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0], { dispatch_at: null });
  const state = snapshot(h);
  for (const phase of ["verify", "close"]) {
    expect(await h.close(pairs[0], { phase }), phase).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^dispatch_marker_missing:/) });
  }
  expect(snapshot(h)).toBe(state);
  expect(h.settleCalls()).toBe(0);
});

it("audits a resumer only when the close finishes on Work Board's exact released receipt, never on verify or an unfinished close", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  h.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("reply lost"); });
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", retryable: true });
  expect(JSON.parse(h.record(pairs[0])!.resumed)).toEqual([]);
  // verify writes nothing, resumer or not; an unfinished close (no released receipt) writes no resumer either.
  const state = snapshot(h);
  expect(await h.close(pairs[0], { phase: "verify", resumedBy: "thr_newlead" })).toMatchObject({ status: "verified" });
  expect(snapshot(h)).toBe(state);
  expect(await h.close(pairs[0], { resumedBy: "thr_newlead" })).toMatchObject({ status: "held", retryable: true });
  expect(await h.close(pairs[0], { resumedBy: "thr_newlead", expectedDispatchAt: "2026-01-02T03:00:00.001Z" })).toMatchObject({ status: "held", retryable: false });
  expect(JSON.parse(h.record(pairs[0])!.resumed)).toEqual([]);
  // The stored decision identity never changes; a different content or actor is still refused.
  expect(h.record(pairs[0])).toMatchObject({ operator: OPERATOR });
  expect(await h.close(pairs[0], { resumedBy: "thr_newlead", operatorThreadId: "thr_newlead" })).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^grant_spent:/) });
  // A wrong receipt is not a finish either.
  h.harness.sdk.stub("plugins.callRpc", async () => ({ ...releasedReceipt(pairs[0]), threadId: "thr_other" }));
  expect(await h.close(pairs[0], { resumedBy: "thr_newlead" })).toMatchObject({ status: "held", retryable: true });
  expect(JSON.parse(h.record(pairs[0])!.resumed)).toEqual([]);
  h.harness.sdk.stub("plugins.callRpc", async () => releasedReceipt(pairs[0]));
  expect(await h.close(pairs[0], { resumedBy: "thr_second" })).toMatchObject({ status: "closed" });
  expect(h.record(pairs[0])).toMatchObject({ state: "closed", operator: OPERATOR });
  expect(JSON.parse(h.record(pairs[0])!.resumed).map((entry: { by: string }) => entry.by)).toEqual(["thr_second"]);
  const closed = snapshot(h);
  for (const phase of ["close", "verify"]) expect(await h.close(pairs[0], { phase, resumedBy: "thr_third" })).toMatchObject({ status: "closed" });
  expect(snapshot(h)).toBe(closed);
  await expect(h.close(pairs[0], { resumedBy: "not-a-thread" })).rejects.toBeTruthy();
});

it("excludes overlapping calls of the same close, so only one settle is ever awaited", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  let release!: (value: unknown) => void;
  const gate = new Promise(resolve => { release = resolve; });
  let settles = 0;
  let second: { status: string; message?: string } | undefined;
  h.harness.sdk.stub("plugins.callRpc", async () => {
    settles += 1;
    // While the first settle is awaited, a second call of the same close arrives: it sends nothing and writes nothing.
    second = await h.close(pairs[0]);
    await gate;
    return releasedReceipt(pairs[0]);
  });
  const first = h.close(pairs[0]);
  await vi.waitFor(() => expect(second).toBeDefined());
  expect(second).toMatchObject({ status: "held", retryable: true, message: expect.stringMatching(/^settle_pending: Another call/) });
  expect(settles).toBe(1);
  expect(h.record(pairs[0])).toMatchObject({ state: "authorized", settle_sent: 1 });
  release(undefined);
  expect(await first).toMatchObject({ status: "closed" });
  expect(h.db().prepare("SELECT COUNT(*) AS n FROM active_card_operator_close_v1").get()).toEqual({ n: 1 });
});

it.each([
  ["a timed out first call", () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); }],
  ["a first call lost to a restart", "restart"],
])("never lifts the guard on a later unbranded held reply after %s, because the earlier call may still commit", async (_name, first) => {
  const h = await setup();
  seedPair(h.db(), pairs[0], { token_digest: digest(TOKEN), marker: "spawn-gate-attempt marker" });
  let calls = 0;
  ordinaryChildOnHost(h, () => {
    calls += 1;
    if (calls === 1) { if (first === "restart") throw new Error("socket closed"); return (first as () => unknown)(); }
    return plainHeld;
  });
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", retryable: true });
  if (first === "restart") await h.reload();
  ordinaryChildOnHost(h, () => plainHeld);
  seedRow(h.db(), "ordinary:probe", { task_id: "task_probe", card_key: "EXA-0", phase: "released", child_id: "thr_old" });
  // The retry is the second send of this approval: a clean held now says nothing about the earlier call.
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", retryable: true, message: expect.stringMatching(/^settle_pending: Work Board has not released/) });
  expect(h.record(pairs[0])).toMatchObject({ state: "authorized", settle_sent: 2 });
  expect(await reconcile(h, pairs[0])).toMatchObject({ status: "held", reasonCode: "reconciliation_pending" });
  expect(h.row(pairs[0])).toMatchObject({ phase: "unknown", childId: null });
  // The exact terminal replay still converges.
  h.harness.sdk.stub("plugins.callRpc", async () => releasedReceipt(pairs[0]));
  h.harness.sdk.stub("threads.get", async () => { throw gone(); });
  h.harness.sdk.stub("threads.list", async () => []);
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed" });
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed" });
});

it("lets a refusal lift the guard again for the next sole call after the guard was lifted once", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  h.harness.sdk.stub("plugins.callRpc", async () => heldReply);
  for (let round = 0; round < 3; round += 1) {
    expect(await h.close(pairs[0]), String(round)).toMatchObject({ status: "held", message: expect.stringMatching(/^settle_pending: Work Board refused the close/) });
    expect(h.record(pairs[0]), String(round)).toMatchObject({ state: "refused", settle_sent: 0 });
  }
  h.harness.sdk.stub("plugins.callRpc", async () => releasedReceipt(pairs[0]));
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed" });
});

it("lets a resumer finish only a decision that is already recorded", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  const state = snapshot(h);
  for (const phase of ["verify", "close"]) {
    expect(await h.close(pairs[0], { phase, resumedBy: "thr_newlead" }), phase).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^resume_without_claim:/) });
  }
  expect(snapshot(h)).toBe(state);
  expect(h.settleCalls()).toBe(0);
});

it.each([
  ["a timed out first call", () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); }],
  ["a first call lost to a restart", "restart"],
])("lifts the guard on a later branded close_refused held reply after %s, since it speaks for every earlier callback", async (_name, first) => {
  const h = await setup();
  seedPair(h.db(), pairs[0], { token_digest: digest(TOKEN), marker: "spawn-gate-attempt marker" });
  let calls = 0;
  ordinaryChildOnHost(h, input => {
    calls += 1;
    if (calls === 1) { if (first === "restart") throw new Error("socket closed"); return (first as () => unknown)(); }
    return input.outcome === "child_stopped" ? heldReply : attachedReceipt(pairs[0]);
  });
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", retryable: true });
  if (first === "restart") { await h.reload(); ordinaryChildOnHost(h, input => input.outcome === "child_stopped" ? heldReply : attachedReceipt(pairs[0])); }
  expect(h.record(pairs[0])).toMatchObject({ state: "authorized", settle_sent: 1 });
  // The retry is the second send; only the branded answer opens the ordinary path again.
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", message: expect.stringMatching(/^settle_pending: Work Board refused the close/) });
  expect(h.record(pairs[0])).toMatchObject({ state: "refused", settle_sent: 0 });
  expect(await reconcile(h, pairs[0])).toMatchObject({ status: "attached", threadId: ORDINARY });
  expect(h.row(pairs[0])).toMatchObject({ phase: "attached", childId: ORDINARY });
});

it.each([
  ["an unbranded held reply", plainHeld],
  ["a held reply with a look-alike prefix", { ...heldReply, message: "x close_refused: nope" }],
  ["a branded held reply with another shape", { ...heldReply, extra: true }],
  ["a branded message on another status", { status: "attached", message: "close_refused: nope" }],
])("keeps the guard on %s even for the first send, because only the branded answer proves nothing is pending", async (_name, answer) => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  h.harness.sdk.stub("plugins.callRpc", async () => answer);
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", retryable: true, message: expect.stringMatching(/^settle_pending: Work Board has not/) });
  expect(h.record(pairs[0])).toMatchObject({ state: "authorized", settle_sent: 1 });
  expect(h.row(pairs[0])).toMatchObject({ phase: "unknown", childId: null });
});

async function refusedClose(staffing = false) {
  const h = await setup();
  const pair = pairs[staffing ? 1 : 0];
  seedPair(h.db(), pair);
  if (staffing) seedStaffing(h.db(), pair);
  h.harness.sdk.stub("plugins.callRpc", async () => heldReply);
  expect(await h.close(pair)).toMatchObject({ status: "held", retryable: true });
  expect(h.record(pair)).toMatchObject({ state: "refused", settle_sent: 0 });
  return { h, pair };
}

it.each([
  ["an unreadable archived listing", (h: Awaited<ReturnType<typeof setup>>) => { h.harness.sdk.stub("threads.list", async () => { throw new Error("down"); }); }, "read_unavailable", true],
  ["an unreadable direct read", (h: Awaited<ReturnType<typeof setup>>) => { h.harness.sdk.stub("threads.get", async () => { throw new Error("down"); }); }, "read_unavailable", true],
  ["a child that is visible again", (h: Awaited<ReturnType<typeof setup>>) => { h.harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: pairs[0].childId, projectId: PROJECT })); }, "child_visible", false],
  ["another admission on the card", (h: Awaited<ReturnType<typeof setup>>) => { seedRow(h.db(), "ordinary:late", { task_id: taskOf(pairs[0]), card_key: pairs[0].cardKey, phase: "dispatching" }); }, "admission_active", false],
])("treats the first send after a refusal as a new close and sends nothing on %s", async (_name, break_, reason, retryable) => {
  const { h, pair } = await refusedClose();
  break_(h);
  const state = snapshot(h);
  const calls = h.settleCalls();
  for (const phase of ["verify", "close"]) {
    expect(await h.close(pair, { phase }), phase).toMatchObject({ status: "held", retryable, message: expect.stringMatching(new RegExp(`^${reason}:`)) });
  }
  // No further settle, no write: the refused record, its audit and the row are exactly as they were.
  expect(h.settleCalls()).toBe(calls);
  expect(snapshot(h)).toBe(state);
  expect(h.record(pair)).toMatchObject({ state: "refused", settle_sent: 0 });
  expect(h.row(pair)).toMatchObject({ phase: "unknown", childId: null });
});

it("sends again after a refusal only when every check passes again, and the real ordinary path stays open until then", async () => {
  const { h, pair } = await refusedClose();
  h.harness.sdk.stub("plugins.callRpc", async () => releasedReceipt(pair));
  expect(await h.close(pair, { phase: "verify" })).toMatchObject({ status: "verified" });
  expect(h.record(pair)).toMatchObject({ state: "refused" });
  expect(await h.close(pair)).toMatchObject({ status: "closed" });
  expect(h.record(pair)).toMatchObject({ state: "closed" });
});

it.each([
  ["the admitted tuple", (db: Db) => db.prepare("UPDATE staffing_admitted_tuple_v1 SET receipt = ?").run(JSON.stringify({ ...admitted, catalogRevision: "catalog-replaced" }))],
  ["the receipt", (db: Db) => db.prepare("UPDATE staffing_receipts_v1 SET outcome = ?").run(JSON.stringify({ attemptId: pairs[1].attemptId, status: "unknown", message: "A replaced receipt." }))],
  ["the launch row", (db: Db) => db.prepare("UPDATE active_card_launches_v1 SET marker = 'changed' WHERE attempt_id = ?").run(pairs[1].attemptId)],
])("sends nothing and keeps the refused state when %s changes during the host reads of a new attempt", async (_name, change) => {
  const { h, pair } = await refusedClose(true);
  const calls = h.settleCalls();
  let changed = false;
  h.harness.sdk.stub("threads.list", async () => { if (!changed) { changed = true; change(h.db()); } return []; });
  h.harness.sdk.stub("plugins.callRpc", async () => releasedReceipt(pair));
  const before = snapshot(h);
  expect(await h.close(pair)).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^(state_changed|staffing_evidence_changed):/) });
  expect(h.settleCalls()).toBe(calls);
  expect(h.record(pair)).toMatchObject({ state: "refused", settle_sent: 0 });
  expect(snapshot(h)).not.toBe(before);
  expect(h.row(pair)).toMatchObject({ phase: "unknown", childId: null });
});

it("continues an ambiguous authorized close exactly, without turning it into a fresh close, even when the host cannot be read", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  h.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("socket hang up"); });
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", retryable: true });
  expect(h.record(pairs[0])).toMatchObject({ state: "authorized", settle_sent: 1 });
  h.harness.sdk.stub("threads.get", async () => { throw new Error("host down"); });
  h.harness.sdk.stub("threads.list", async () => { throw new Error("host down"); });
  h.harness.sdk.stub("plugins.callRpc", async () => releasedReceipt(pairs[0]));
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed" });
});

it.each([
  ["a missing digest", null],
  ["an empty digest", ""],
  ["an uppercase digest", "A1".repeat(32)],
  ["a short digest", "a1".repeat(31)],
  ["a long digest", "a1".repeat(33)],
  ["a non-hex digest", "g1".repeat(32)],
])("refuses a Staffing v1 receipt with %s before spending or settling anything", async (_name, bound) => {
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  seedStaffing(h.db(), pairs[1]);
  h.db().prepare("UPDATE staffing_receipts_v1 SET bound_digest = ?").run(bound);
  const state = snapshot(h);
  for (const phase of ["verify", "close"]) {
    expect(await h.close(pairs[1], { phase }), phase).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^staffing_tuple_unverifiable:/) });
  }
  expect(snapshot(h)).toBe(state);
  expect(h.settleCalls()).toBe(0);
  expect(h.harness.sdk.callsTo("threads.get")).toHaveLength(0);
});

it("pins the valid original binding digest in the receipt evidence", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  seedStaffing(h.db(), pairs[1]);
  expect(await h.close(pairs[1])).toMatchObject({ status: "closed" });
  expect(h.db().prepare("SELECT bound_digest AS bound FROM staffing_receipts_v1").get()).toEqual({ bound: BOUND });
  expect(JSON.parse(h.record(pairs[1])!.staffing).receiptDigest).toMatch(/^[0-9a-f]{64}$/);
});

/** The module on a ledger the test owns, so it shares its memory with the gate calls a real start makes. */
async function ownLedger() {
  const { createActiveCardLedger } = await import("./active-card-ledger");
  const { createOperatorClose } = await import("./active-card-operator-close");
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate", sdk: { projects: { list: async () => [{ id: PROJECT, name: "Sample" }] } } });
  cleanups.push(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  db.exec("CREATE TABLE IF NOT EXISTS tokens (digest TEXT PRIMARY KEY, project TEXT NOT NULL, parent TEXT NOT NULL, brief TEXT NOT NULL, expires INTEGER NOT NULL)");
  const settle = vi.fn(async () => releasedReceipt(pairs[0]));
  harness.sdk.stub("threads.get", async () => { throw gone(); });
  harness.sdk.stub("threads.list", async () => []);
  harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.185.0" }] }));
  harness.sdk.stub("plugins.callRpc", settle);
  const previous = createActiveCardLedger(db);
  return { bb, db, harness, settle, previous, activate: () => {
    const ledger = createActiveCardLedger(db);
    return { ledger, close: createOperatorClose(bb, db, ledger, () => undefined) };
  } };
}
const closeInput = (pair: Pair, phase: "verify" | "close") => ({ phase, ...DECISION, operatorThreadId: OPERATOR, taskId: taskOf(pair), taskKey: pair.cardKey,
  workBoardProjectId: "tracker", bbProjectId: PROJECT, parentThreadId: PARENT, role: "executor", attemptId: pair.attemptId, reservationId: pair.reservationId,
  childThreadId: pair.childId, expectedDispatchAt: DISPATCHED, facts: {} });

it("never treats an old reserve_pending row as unsubmitted once this activation's gate let a start reuse it, whatever its age", async () => {
  const o = await ownLedger();
  seedPair(o.db, pairs[0]);
  // Bound by an earlier activation on another task id of the same card key; nothing was ever written to it.
  seedRow(o.db, "ordinary:old", { task_id: "task_other", card_key: pairs[0].cardKey, phase: "reserve_pending", dispatch_at: null });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 120_000);
  const { ledger, close } = o.activate();
  vi.setSystemTime(Date.now() + 60_000);
  // A real start now reuses that row: its own task has nothing unresolved, so it passes the gate and goes on to reserve.
  expect(ledger.unresolved("task_other", "ordinary:old")).toBeUndefined();
  expect(ledger.passedGateThisActivation("ordinary:old")).toBe(true);
  const state = JSON.stringify(o.db.prepare("SELECT * FROM active_card_launches_v1 ORDER BY local_id").all());
  const grant = { ...DECISION, operatorThreadId: "thr_manager", pairs: [{ taskKey: pairs[0].cardKey, attemptId: pairs[0].attemptId, reservationId: pairs[0].reservationId,
    childThreadId: pairs[0].childId, workBoardProjectId: "tracker" }] };
  expect(close.install(grant)).toEqual({ status: "installed", pairs: 1 });
  for (const phase of ["verify", "close"] as const) {
    expect(await close.close(closeInput(pairs[0], phase) as never, new AbortController().signal), phase).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^reserve_in_flight:/) });
  }
  expect(o.settle).not.toHaveBeenCalled();
  expect(JSON.stringify(o.db.prepare("SELECT * FROM active_card_launches_v1 ORDER BY local_id").all())).toBe(state);
  expect(o.db.prepare("SELECT COUNT(*) AS n FROM active_card_operator_close_v1").get()).toEqual({ n: 0 });
});

it("still closes after a real local refusal of an old row in the same activation, and an untouched old row after the margin", async () => {
  const refused = await ownLedger();
  seedPair(refused.db, pairs[0]);
  seedRow(refused.db, "ordinary:old", { task_id: taskOf(pairs[0]), card_key: pairs[0].cardKey, phase: "reserve_pending", dispatch_at: null });
  vi.useFakeTimers({ toFake: ["Date"] });
  const a = refused.activate();
  // The start reusing it is refused by the unresolved gate (the pair's own task is fenced) before any reserve call.
  expect(a.ledger.unresolved(taskOf(pairs[0]), "ordinary:old")).toMatchObject({ attemptId: pairs[0].attemptId });
  const grant = { ...DECISION, operatorThreadId: "thr_manager", pairs: [{ taskKey: pairs[0].cardKey, attemptId: pairs[0].attemptId, reservationId: pairs[0].reservationId,
    childThreadId: pairs[0].childId, workBoardProjectId: "tracker" }] };
  expect(a.close.install(grant)).toEqual({ status: "installed", pairs: 1 });
  expect(await a.close.close(closeInput(pairs[0], "close") as never, new AbortController().signal)).toMatchObject({ status: "closed" });
  const quiet = await ownLedger();
  seedPair(quiet.db, pairs[0]);
  seedRow(quiet.db, "ordinary:old", { task_id: "task_other", card_key: pairs[0].cardKey, phase: "reserve_pending", dispatch_at: null });
  const b = quiet.activate();
  vi.setSystemTime(Date.now() + 31_000);
  expect(b.close.install(grant)).toEqual({ status: "installed", pairs: 1 });
  expect(await b.close.close(closeInput(pairs[0], "close") as never, new AbortController().signal)).toMatchObject({ status: "closed" });
});

it.each([
  ["a null child_at", null],
  ["a stored child_at", "2026-01-02T03:00:07.000Z"],
])("keeps child_at exactly as stored (%s) on the operator release and records the close time only as closed_at", async (_name, childAt) => {
  const h = await setup();
  seedPair(h.db(), pairs[0], { child_at: childAt });
  const rowOf = () => h.db().prepare("SELECT phase, child_id AS childId, child_at AS childAt FROM active_card_launches_v1 WHERE attempt_id = ?").get(pairs[0].attemptId);
  expect(rowOf()).toMatchObject({ childAt });
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed" });
  expect(rowOf()).toEqual({ phase: "released", childId: pairs[0].childId, childAt });
  const record = h.record(pairs[0])!;
  expect(record.closed_at).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
  expect(record.closed_at).not.toBe(childAt);
});

it("never lets a resumer reauthorize or send on a known-refused close, and keeps the original operator's paths", async () => {
  const { h, pair } = await refusedClose();
  const state = snapshot(h);
  const calls = h.settleCalls();
  const reads = h.harness.sdk.callsTo("threads.get").length + h.harness.sdk.callsTo("threads.list").length;
  for (const phase of ["verify", "close"]) {
    expect(await h.close(pair, { phase, resumedBy: "thr_newlead" }), phase).toMatchObject({ status: "held", retryable: false, message: expect.stringMatching(/^resume_not_allowed:/) });
  }
  // Zero changed rows (also the audit's resumer list), zero additional RPCs, zero host reads.
  expect(snapshot(h)).toBe(state);
  expect(h.settleCalls()).toBe(calls);
  expect(h.harness.sdk.callsTo("threads.get").length + h.harness.sdk.callsTo("threads.list").length).toBe(reads);
  expect(h.record(pair)).toMatchObject({ state: "refused", settle_sent: 0, resumed: "[]" });
  // The original operator still starts the new attempt and finishes it.
  h.harness.sdk.stub("plugins.callRpc", async () => releasedReceipt(pair));
  expect(await h.close(pair)).toMatchObject({ status: "closed" });
});

it("keeps a resumer from lifting the guard of an ambiguous close, which stays the original operator's to resolve", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  h.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("socket hang up"); });
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", retryable: true });
  h.harness.sdk.stub("plugins.callRpc", async () => heldReply);
  expect(await h.close(pairs[0], { resumedBy: "thr_newlead" })).toMatchObject({ status: "held", retryable: true, message: expect.stringMatching(/^settle_pending: Work Board has not/) });
  expect(h.record(pairs[0])).toMatchObject({ state: "authorized", resumed: "[]" });
  // The same operator's ambiguous replay is unchanged: the branded refusal lifts the guard.
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", message: expect.stringMatching(/^settle_pending: Work Board refused the close/) });
  expect(h.record(pairs[0])).toMatchObject({ state: "refused" });
});

it.each([
  ["a fresh verify", false],
  ["a verify of a known-refused close", true],
])("never verifies positively when the row, tuple or receipt shifts during the host reads of %s", async (_name, refused) => {
  const shifts: [string, (db: Db) => void][] = [
    ["the launch row", db => db.prepare("UPDATE active_card_launches_v1 SET marker = 'shifted' WHERE attempt_id = ?").run(pairs[1].attemptId)],
    ["the dispatch marker", db => db.prepare("UPDATE active_card_launches_v1 SET dispatch_at = '2026-01-02T03:00:00.001Z' WHERE attempt_id = ?").run(pairs[1].attemptId)],
    ["the admitted tuple", db => db.prepare("UPDATE staffing_admitted_tuple_v1 SET receipt = ?").run(JSON.stringify({ ...admitted, catalogRevision: "catalog-replaced" }))],
    ["the receipt", db => db.prepare("UPDATE staffing_receipts_v1 SET outcome = ?").run(JSON.stringify({ attemptId: pairs[1].attemptId, status: "unknown", message: "A replaced receipt." }))],
    ["another admission on the card", db => seedRow(db, "ordinary:appears", { task_id: taskOf(pairs[1]), card_key: pairs[1].cardKey, phase: "dispatching" })],
  ];
  for (const [name, shift] of shifts) {
    const { h, pair } = await refusedClose(true).then(r => refused ? r : null).then(async r => r ?? { h: await setup(), pair: pairs[1] });
    if (!refused) { seedPair(h.db(), pair); seedStaffing(h.db(), pair); }
    let shifted = false;
    h.harness.sdk.stub("threads.list", async () => { if (!shifted) { shifted = true; shift(h.db()); } return []; });
    const calls = h.settleCalls();
    const result = await h.close(pair, { phase: "verify" });
    expect(result.status, name).toBe("held");
    expect(result, name).toMatchObject({ retryable: false });
    expect(h.settleCalls(), name).toBe(calls);
    if (refused) expect(h.record(pair), name).toMatchObject({ state: "refused", settle_sent: 0 });
    else expect(h.record(pair), name).toBeUndefined();
  }
  // Nothing shifting: verified, with the validated marker.
  const calm = refused ? (await refusedClose(true)).h : await setup();
  if (!refused) { seedPair(calm.db(), pairs[1]); seedStaffing(calm.db(), pairs[1]); }
  expect(await calm.close(pairs[1], { phase: "verify" })).toMatchObject({ status: "verified", dispatchAt: DISPATCHED });
});

it("saves the fresh evidence of a retry after a refusal with the transition, keeps the refused send's as history and links the terminal record to the send that succeeded", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-02T05:00:00.000Z"));
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  seedStaffing(h.db(), pairs[1]);
  const factsA = { attachedAt: { at: "2026-01-02T03:00:01.000Z", source: "snapshot:a" }, finalMessageAt: { at: "2026-01-02T03:00:03.000Z", source: "snapshot:a" } };
  const factsB = { attachedAt: { at: "2026-01-02T03:00:01.500Z", source: "snapshot:b" }, detachedMissingAt: { at: "2026-01-02T03:00:09.000Z", source: "snapshot:b" } };
  // Snapshot A: a send that Work Board refused.
  h.harness.sdk.stub("plugins.callRpc", async () => heldReply);
  expect(await h.close(pairs[1], { facts: factsA })).toMatchObject({ status: "held", retryable: true });
  const refused = h.record(pairs[1])!;
  expect(refused).toMatchObject({ state: "refused", evidence_seq: 1, history: "[]" });
  const identity = { operator: refused.operator, decision_id: refused.decision_id, authorized_at: refused.authorized_at, task_id: refused.task_id, child_id: refused.child_id };
  // Snapshot B: a later send after the refusal, with other facts, a later host observation and the successful settle.
  vi.setSystemTime(new Date("2026-01-02T05:10:00.000Z"));
  h.harness.sdk.stub("plugins.callRpc", async () => releasedReceipt(pairs[1]));
  expect(await h.close(pairs[1], { facts: factsB })).toMatchObject({ status: "closed" });
  const done = h.record(pairs[1])!;
  expect(done).toMatchObject({ state: "closed", evidence_seq: 2, operator: identity.operator, decision_id: identity.decision_id,
    authorized_at: identity.authorized_at, task_id: identity.task_id, child_id: identity.child_id });
  // The terminal audit references B: the current facts, host observation and staffing audit are the retry's.
  const notRecorded = { at: null, source: "not-recorded" };
  expect(JSON.parse(done.facts)).toEqual({ attachedAt: factsB.attachedAt, finalMessageAt: notRecorded, detachedMissingAt: factsB.detachedMissingAt });
  expect(JSON.parse(done.observed).at).toBe("2026-01-02T05:10:00.000Z");
  expect(JSON.parse(done.staffing).facts).toEqual(JSON.parse(done.facts));
  // A stays in history, not overwritten: its facts, its host observation, its staffing audit and the refusal.
  const history = JSON.parse(done.history);
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({ seq: 1, ended: "refused", refusedAt: "2026-01-02T05:00:00.000Z", archivedAt: "2026-01-02T05:10:00.000Z" });
  expect(history[0].facts).toEqual({ attachedAt: factsA.attachedAt, finalMessageAt: factsA.finalMessageAt, detachedMissingAt: notRecorded });
  expect(history[0].observed.at).toBe("2026-01-02T05:00:00.000Z");
  expect(history[0].staffing.facts).toEqual(history[0].facts);
  expect(history[0].staffing.tupleDigest).toBe(JSON.parse(done.staffing).tupleDigest);
});

it("grows the history with every refused send and never rewrites an earlier snapshot", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-02T06:00:00.000Z"));
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  h.harness.sdk.stub("plugins.callRpc", async () => heldReply);
  for (const [index, minute] of ["00", "10", "20"].entries()) {
    vi.setSystemTime(new Date(`2026-01-02T06:${minute}:00.000Z`));
    await h.close(pairs[0], { facts: { attachedAt: { at: `2026-01-02T03:00:0${index}.000Z`, source: `snapshot:${index}` } } });
  }
  const record = h.record(pairs[0])!;
  expect(record).toMatchObject({ state: "refused", evidence_seq: 3 });
  const history = JSON.parse(record.history) as { seq: number; observed: { at: string }; facts: { attachedAt: { source: string } } }[];
  expect(history.map(entry => [entry.seq, entry.observed.at, entry.facts.attachedAt.source])).toEqual([
    [1, "2026-01-02T06:00:00.000Z", "snapshot:0"], [2, "2026-01-02T06:10:00.000Z", "snapshot:1"],
  ]);
});

it.each([
  ["the dispatch marker", (db: Db, pair: Pair) => db.prepare("UPDATE active_card_launches_v1 SET dispatch_at = '2026-01-02T03:00:00.001Z' WHERE attempt_id = ?").run(pair.attemptId)],
  ["the parent", (db: Db, pair: Pair) => db.prepare("UPDATE active_card_launches_v1 SET parent_thread_id = 'thr_otherparent' WHERE attempt_id = ?").run(pair.attemptId)],
  ["the role", (db: Db, pair: Pair) => db.prepare("UPDATE active_card_launches_v1 SET role = 'reviewer' WHERE attempt_id = ?").run(pair.attemptId)],
  ["the task", (db: Db, pair: Pair) => db.prepare("UPDATE active_card_launches_v1 SET task_id = 'task_moved' WHERE attempt_id = ?").run(pair.attemptId)],
  ["the request digest", (db: Db, pair: Pair) => db.prepare("UPDATE active_card_launches_v1 SET request_digest = 'digest-moved' WHERE attempt_id = ?").run(pair.attemptId)],
])("writes nothing locally from a finalization when %s moves while the settle callback is pending, even with an exact committed reply", async (_name, move) => {
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  seedStaffing(h.db(), pairs[1]);
  const audit = () => JSON.stringify([h.db().prepare("SELECT * FROM staffing_receipts_v1").all(), h.db().prepare("SELECT * FROM staffing_admitted_tuple_v1").all()]);
  const before = audit();
  let moved = false;
  h.harness.sdk.stub("plugins.callRpc", async () => { if (!moved) { moved = true; move(h.db(), pairs[1]); } return releasedReceipt(pairs[1]); });
  const result = await h.close(pairs[1]);
  expect(result).toMatchObject({ status: "held", retryable: true, message: expect.stringMatching(/^local_pending:/) });
  // No release, no audit closing, no staffing write: the record stays authorized under the guard.
  expect(h.row(pairs[1])).toMatchObject({ phase: "unknown", childId: null });
  expect(h.record(pairs[1])).toMatchObject({ state: "authorized", closed_at: null });
  expect(audit()).toBe(before);
});

it("returns the recorded dispatch marker on close and on a closed replay, whatever the ledger row says afterwards", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed", dispatchAt: DISPATCHED });
  expect(h.record(pairs[0])).toMatchObject({ dispatch_at: DISPATCHED });
  // The row is later touched by another path; the answer is still the recorded marker, and a request carrying it still matches.
  h.db().prepare("UPDATE active_card_launches_v1 SET dispatch_at = '2026-01-02T09:00:00.000Z' WHERE attempt_id = ?").run(pairs[0].attemptId);
  expect(await h.close(pairs[0], { phase: "verify" })).toMatchObject({ status: "closed", dispatchAt: DISPATCHED });
});

it("holds on an exact-ID listing that returns an unrelated or malformed thread, and only an empty well-formed answer proves absence", async () => {
  const cases: [string, unknown][] = [
    ["a short list with an unrelated ID", [makeThreadResponse({ id: "thr_unrelated", projectId: PROJECT })]],
    ["a list with a malformed entry", [{ nope: true }]],
    ["a list with a null entry", [null]],
  ];
  for (const archived of [true, false]) {
    for (const [name, answer] of cases) {
      const h = await setup();
      seedPair(h.db(), pairs[0]);
      h.harness.sdk.stub("threads.list", async (arg: { archived: boolean }) => arg.archived === archived ? answer : []);
      const state = snapshot(h);
      for (const phase of ["verify", "close"]) {
        expect(await h.close(pairs[0], { phase }), `${name} ${phase}`).toMatchObject({ status: "held", retryable: true, message: expect.stringMatching(/^read_unavailable:/) });
      }
      expect(snapshot(h), name).toBe(state);
      expect(h.settleCalls(), name).toBe(0);
    }
  }
});

it("makes the start gate cover the exact project and card of an authorized close, whatever the starting task, and nothing else", async () => {
  const { createActiveCardLedger } = await import("./active-card-ledger");
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  h.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("reply lost"); });
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", retryable: true });
  const gate = createActiveCardLedger(h.db());
  const start = (local: string, fields: Record<string, unknown>) => { seedRow(h.db(), local, { phase: "reserve_pending", dispatch_at: null, ...fields }); return gate.unresolved(String(fields.task_id), local); };
  // Same card key, another task id: refused before reserve while the close awaits its settle.
  expect(start("ordinary:samekey", { task_id: "task_other", card_key: pairs[0].cardKey })).toMatchObject({ attemptId: pairs[0].attemptId });
  expect(gate.refusedBeforeReserve("ordinary:samekey")).toBe(true);
  // Another card, or the same key in another project, behaves as before.
  expect(start("ordinary:othercard", { task_id: "task_third", card_key: "EXA-77" })).toBeUndefined();
  expect(start("ordinary:otherproject", { task_id: "task_fourth", card_key: pairs[0].cardKey, bb_project_id: "proj_other" })).toBeUndefined();
});

it("stores the observed refusal time with the state change and gives the history entry that time as refusedAt, never the retry time", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-02T07:00:00.000Z"));
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  h.harness.sdk.stub("plugins.callRpc", async () => heldReply);
  expect(await h.close(pairs[0])).toMatchObject({ status: "held" });
  // T1: refused; the time is stored with the state.
  expect(h.record(pairs[0])).toMatchObject({ state: "refused", refused_at: "2026-01-02T07:00:00.000Z" });
  // T2: a later retry that is refused again keeps T1 in the history entry and archives it at T2.
  vi.setSystemTime(new Date("2026-01-02T07:30:00.000Z"));
  expect(await h.close(pairs[0])).toMatchObject({ status: "held" });
  const record = h.record(pairs[0])!;
  expect(record).toMatchObject({ state: "refused", refused_at: "2026-01-02T07:30:00.000Z", evidence_seq: 2 });
  expect(JSON.parse(record.history)).toEqual([expect.objectContaining({ seq: 1, ended: "refused", refusedAt: "2026-01-02T07:00:00.000Z", archivedAt: "2026-01-02T07:30:00.000Z" })]);
  expect(JSON.parse(record.history)[0]).not.toHaveProperty("endedAt");
});

it("answers the same dispatch marker that the terminal audit pins and that verify validated", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  seedStaffing(h.db(), pairs[1]);
  const verified = await h.close(pairs[1], { phase: "verify" });
  const closed = await h.close(pairs[1]);
  const record = h.record(pairs[1])!;
  expect(closed.status).toBe("closed");
  expect(closed.dispatchAt).toBe(verified.dispatchAt);
  expect(closed.dispatchAt).toBe(record.dispatch_at);
  expect(JSON.parse(record.staffing).dispatchClaimed.at).toBe(record.dispatch_at);
  expect(record.closed_at).toBeTruthy();
});

it("writes nothing terminal and answers no closed marker when the marker moved before the release", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  h.harness.sdk.stub("plugins.callRpc", async () => {
    h.db().prepare("UPDATE active_card_launches_v1 SET dispatch_at = '2026-01-02T03:00:00.001Z' WHERE attempt_id = ?").run(pairs[0].attemptId);
    return releasedReceipt(pairs[0]);
  });
  const result = await h.close(pairs[0]);
  expect(result.status).toBe("held");
  expect(result.dispatchAt).toBeUndefined();
  expect(h.record(pairs[0])).toMatchObject({ state: "authorized", closed_at: null, dispatch_at: DISPATCHED });
});

// The one optional `operatorClose: true` tag on `activeCards.settle.v1`: only the approved close's child_stopped, never another call.
it("sends the operator tag in the approved close's callback and in no other settle call", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed" });
  const sent = h.harness.sdk.callsTo("plugins.callRpc").map(args => (args[0] as { input: Record<string, unknown> }).input);
  expect(sent).toEqual([{ attemptId: pairs[0].attemptId, reservationId: pairs[0].reservationId, outcome: "child_stopped",
    threadId: pairs[0].childId, operatorClose: true }]);
});

it("leaves every ordinary settle byte for byte untagged and refuses the tag on any other outcome without a call", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate" });
  cleanups.push(() => harness.lifecycle.dispose());
  const call = vi.fn(async () => ({ status: "held", reasonCode: "unsupported", message: "x", retryable: false }));
  harness.sdk.stub("plugins.callRpc", call);
  const client = createActiveCards(bb.sdk);
  const base = { attemptId: "attempt", reservationId: "reservation" };
  for (const outcome of ["no_start", "unknown"] as const) await client.settle({ ...base, outcome }, new AbortController().signal);
  await client.settle({ ...base, outcome: "child_confirmed", threadId: "thr_child" }, new AbortController().signal);
  await client.settle({ ...base, outcome: "child_stopped", threadId: "thr_child" }, new AbortController().signal);
  expect(JSON.stringify(call.mock.calls)).not.toContain("operatorClose");
  expect(call.mock.calls).toHaveLength(4);
  for (const outcome of ["no_start", "unknown", "child_confirmed"] as const) {
    await expect(client.settle({ ...base, outcome, threadId: "thr_child", operatorClose: true } as never, new AbortController().signal)).rejects.toBeTruthy();
  }
  await expect(client.settle({ ...base, outcome: "child_stopped", threadId: "thr_child", operatorClose: false } as never, new AbortController().signal)).rejects.toBeTruthy();
  expect(call.mock.calls).toHaveLength(4);
});

it("emits the operator tag from exactly one place in the plugin sources", () => {
  const dir = new URL(".", import.meta.url).pathname;
  const hits = readdirSync(dir).filter(name => name.endsWith(".ts") && !name.endsWith(".test.ts") && name !== "active-cards.ts")
    .flatMap(name => (readFileSync(dir + name, "utf8").match(/operatorClose\s*:\s*true/g) ?? []).map(() => name));
  expect(hits).toEqual(["active-card-operator-close.ts"]);
  // The client itself only declares and forwards the key; it never sets it.
  const client = readFileSync(dir + "active-cards.ts", "utf8").replace(/\/\/.*$/gm, "");
  expect(client.match(/operatorClose\s*:\s*true/g)).toHaveLength(1);
  expect(client).not.toMatch(/operatorClose\s*=/);
});

it("keeps the ordinary reconcile settle of a released bound attempt untagged and unchanged", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate" });
  cleanups.push(() => harness.lifecycle.dispose());
  const ledger = createActiveCardLedger(bb.storage.database());
  const binding = { localId: "attempt", attemptId: "attempt", taskId: "task", bbProjectId: "proj_example", parentThreadId: "thr_parent",
    role: "executor", requestDigest: "binding", cardKey: "EXA-11", sourceBranch: "main", sourceCommit: "a".repeat(40) };
  ledger.bind(binding);
  ledger.recordAdmission("attempt", "reservation", binding);
  ledger.claimDispatch("attempt", new Date().toISOString(), "marker");
  ledger.recordChild("attempt", "thr_child");
  ledger.transition("attempt", "child_confirmed", "attached");
  ledger.transition("attempt", "attached", "released");
  const call = vi.fn(async () => ({ status: "held", reasonCode: "unsupported", message: "x", retryable: false }));
  harness.sdk.stub("plugins.callRpc", call);
  await createActiveCardRecovery(bb, ledger).reconcile("attempt", "reservation", new AbortController().signal);
  expect(call.mock.calls).toHaveLength(1);
  expect((call.mock.calls[0] as unknown as [{ input: unknown }])[0].input).toEqual({ attemptId: "attempt", reservationId: "reservation",
    outcome: "child_stopped", threadId: "thr_child" });
});

// The host-reported Work Board release must be at or above 0.185.0 before authorization, before the send, and for `verify`.
const unapprovedWorkBoard: [string, () => unknown, string, boolean][] = [
  ["a missing Work Board", () => ({ plugins: [{ id: "account-pool", enabled: true, version: "9.0.0" }] }), "wb_version_unapproved", false],
  ["a disabled Work Board", () => ({ plugins: [{ id: "work-board", enabled: false, version: "0.185.0" }] }), "wb_version_unapproved", false],
  ["an unparsable version", () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.185" }] }), "wb_version_unapproved", false],
  ["a rolled-back 0.184.2", () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.184.2" }] }), "wb_version_unapproved", false],
  ["a pre-release of the floor", () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.185.0-rc.1" }] }), "wb_version_unapproved", false],
  ["a pre-release of a later version", () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.186.0-rc.1" }] }), "wb_version_unapproved", false],
  ["a pre-release of a later major", () => ({ plugins: [{ id: "work-board", enabled: true, version: "1.0.0-beta.2" }] }), "wb_version_unapproved", false],
  ["a failed list read", () => { throw new Error("inventory down"); }, "wb_version_unreadable", true],
  ["an aborted list read", () => { throw new DOMException("aborted", "AbortError"); }, "wb_version_unreadable", true],
];

it.each(unapprovedWorkBoard)("refuses a fresh close and a verify with %s, with no read, write or send", async (_name, report, reason, retryable) => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  h.wb.list = async () => report();
  const state = snapshot(h);
  for (const phase of ["close", "verify"]) {
    expect(await h.close(pairs[0], { phase })).toMatchObject({ status: "held", retryable, message: expect.stringMatching(new RegExp(`^${reason}:`)) });
  }
  expect(snapshot(h)).toBe(state);
  expect(h.record(pairs[0])).toBeUndefined();
  expect(h.harness.sdk.callsTo("threads.get")).toHaveLength(0);
  expect(h.settleCalls()).toBe(0);
});

it.each(["0.185.0", "0.185.1", "0.186.0", "1.0.0+build.5"])("accepts the stable Work Board %s for verify and close", async version => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  h.wb.list = async () => ({ plugins: [{ id: "work-board", enabled: true, version }] });
  expect(await h.close(pairs[0], { phase: "verify" })).toMatchObject({ status: "verified" });
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed" });
});

const approvedList = () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.185.0" }] });

it.each(unapprovedWorkBoard)("leaves storage unchanged when Work Board turns out to be %s on the second read, after a good first read, and the same call completes once approved", async (_name, report) => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  let reads = 0;
  h.wb.list = async () => (++reads === 1 ? approvedList() : report());
  const state = snapshot(h);
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", message: expect.stringMatching(/^wb_version_un/) });
  expect(reads).toBe(2);
  expect(snapshot(h)).toBe(state);
  expect(h.record(pairs[0])).toBeUndefined();
  expect(h.settleCalls()).toBe(0);
  h.wb.list = async () => approvedList();
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed" });
  expect(h.settleCalls()).toBe(1);
});

it("reads Work Board twice before the first write of a fresh close, once more per ambiguous continuation, and never for a closed readback", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  let reads = 0;
  h.wb.list = async () => { reads++; return approvedList(); };
  h.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("timeout"); });
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", message: expect.stringMatching(/^settle_pending:/) });
  expect(reads).toBe(2);
  reads = 0;
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", message: expect.stringMatching(/^settle_pending:/) });
  expect(reads).toBe(1);
  h.harness.sdk.stub("plugins.callRpc", async () => releasedReceipt(pairs[0]));
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed" });
  reads = 0;
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed" });
  expect(await h.close(pairs[0], { phase: "verify" })).toMatchObject({ status: "closed" });
  expect(reads).toBe(0);
});

it.each(unapprovedWorkBoard)("leaves a refused close unchanged when Work Board turns out to be %s on the second read, and re-authorizes once approved", async (_name, report) => {
  const { h, pair } = await refusedClose();
  const state = snapshot(h);
  const calls = h.settleCalls();
  let reads = 0;
  h.wb.list = async () => (++reads === 1 ? approvedList() : report());
  expect(await h.close(pair)).toMatchObject({ status: "held", message: expect.stringMatching(/^wb_version_un/) });
  expect(reads).toBe(2);
  expect(snapshot(h)).toBe(state);
  expect(h.settleCalls()).toBe(calls);
  expect(h.record(pair)).toMatchObject({ state: "refused" });
  h.wb.list = async () => approvedList();
  h.harness.sdk.stub("plugins.callRpc", async () => releasedReceipt(pair));
  expect(await h.close(pair)).toMatchObject({ status: "closed" });
});

it.each(unapprovedWorkBoard)("keeps a refused close untouched on %s and a closed readback needs no Work Board at all", async (_name, report) => {
  const { h, pair } = await refusedClose();
  const state = snapshot(h);
  const calls = h.settleCalls();
  h.wb.list = async () => report();
  expect(await h.close(pair)).toMatchObject({ status: "held", message: expect.stringMatching(/^wb_version_un/) });
  expect(snapshot(h)).toBe(state);
  expect(h.settleCalls()).toBe(calls);

  const done = await setup();
  seedPair(done.db(), pairs[0]);
  expect(await done.close(pairs[0])).toMatchObject({ status: "closed" });
  const closedState = snapshot(done);
  const sent = done.settleCalls();
  done.wb.list = async () => report();
  expect(await done.close(pairs[0], { phase: "verify" })).toMatchObject({ status: "closed" });
  expect(await done.close(pairs[0])).toMatchObject({ status: "closed" });
  expect(snapshot(done)).toBe(closedState);
  expect(done.settleCalls()).toBe(sent);
});

it("holds an ambiguous authorized close on a rolled-back Work Board without a read or send, for verify too", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  h.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("timeout"); });
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", message: expect.stringMatching(/^settle_pending:/) });
  const state = snapshot(h);
  const calls = h.settleCalls();
  h.wb.list = async () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.184.2" }] });
  expect(await h.close(pairs[0], { phase: "verify" })).toMatchObject({ status: "held", message: expect.stringMatching(/^wb_version_unapproved:/) });
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", message: expect.stringMatching(/^wb_version_unapproved:/) });
  expect(snapshot(h)).toBe(state);
  expect(h.settleCalls()).toBe(calls);
});

// A Work Board rolled back while the settle was in flight makes neither response-driven write: the record and the fence stay as they were.
it.each(unapprovedWorkBoard)("makes no release, audit or receipt write when Work Board turns out to be %s after an exact released answer, and converges once approved", async (_name, report) => {
  const h = await setup();
  seedPair(h.db(), pairs[1]);
  seedStaffing(h.db(), pairs[1]);
  let during = "";
  let flipped = false;
  h.harness.sdk.stub("plugins.callRpc", async () => {
    // Only the first, in-flight callback finds Work Board rolled back; a replay after the approval is back sees it healthy.
    if (!flipped) { flipped = true; h.wb.list = async () => report(); during = snapshot(h); }
    return releasedReceipt(pairs[1]);
  });
  const answer = await h.close(pairs[1]);
  // The settle was sent and answered: the hold is retryable, names the approved-version reason and never says nothing was sent.
  expect(answer).toMatchObject({ status: "held", retryable: true, message: expect.stringMatching(/^wb_version_un(approved|readable): The settle was sent and Work Board answered with the exact released receipt/) });
  expect(answer.message).toContain("the close is not finished");
  expect(answer.message).toContain("Replay the same call");
  expect(answer.message).not.toMatch(/nothing is written or sent|not sent|no settle/i);
  expect(snapshot(h)).toBe(during);
  expect(h.row(pairs[1])).toMatchObject({ phase: "unknown", childId: null });
  expect(h.receipt(pairs[1])).toMatchObject({ status: "unknown" });
  expect(h.record(pairs[1])).toMatchObject({ state: "authorized", settle_sent: 1, closed_at: null });
  h.wb.list = async () => approvedList();
  expect(await h.close(pairs[1])).toMatchObject({ status: "closed" });
  expect(h.row(pairs[1])).toMatchObject({ phase: "released", childId: pairs[1].childId });
  expect(h.receipt(pairs[1])).toMatchObject({ status: "started", attachment: "pending" });
  const closed = snapshot(h);
  const calls = h.settleCalls();
  h.wb.list = async () => report();
  expect(await h.close(pairs[1])).toMatchObject({ status: "closed" });
  expect(snapshot(h)).toBe(closed);
  expect(h.settleCalls()).toBe(calls);
});

it.each(unapprovedWorkBoard)("keeps the guard and the record when Work Board turns out to be %s after a branded close_refused answer, and lifts it once approved", async (_name, report) => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  let during = "";
  let flipped = false;
  h.harness.sdk.stub("plugins.callRpc", async () => {
    // Only the first, in-flight callback finds Work Board rolled back; a replay after the approval is back sees it healthy.
    if (!flipped) { flipped = true; h.wb.list = async () => report(); during = snapshot(h); }
    return heldReply;
  });
  const answer = await h.close(pairs[0]);
  expect(answer).toMatchObject({ status: "held", retryable: true, message: expect.stringMatching(/^wb_version_un(approved|readable): The settle was sent and Work Board answered close_refused/) });
  expect(answer.message).toContain("no release is claimed");
  expect(answer.message).not.toMatch(/released the attempt|nothing is written or sent|not sent|no settle/i);
  expect(snapshot(h)).toBe(during);
  expect(h.record(pairs[0])).toMatchObject({ state: "authorized", settle_sent: 1, refused_at: null });
  h.wb.list = async () => approvedList();
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", message: expect.stringMatching(/^settle_pending: Work Board refused/) });
  expect(h.record(pairs[0])).toMatchObject({ state: "refused" });
});

// The inventory read is the last await before a send: whatever it let change is read again, with nothing awaited before the send count.
const movedDuringInventory: [string, number, (db: Db) => void][] = [
  ["the launch phase", 0, db => { db.prepare("UPDATE active_card_launches_v1 SET phase = 'no_start' WHERE attempt_id = ?").run(pairs[0].attemptId); }],
  ["the task scope", 0, db => { db.prepare("UPDATE active_card_launches_v1 SET task_id = 'task_other' WHERE attempt_id = ?").run(pairs[0].attemptId); }],
  ["the request digest", 0, db => { db.prepare("UPDATE active_card_launches_v1 SET request_digest = 'another' WHERE attempt_id = ?").run(pairs[0].attemptId); }],
  ["the dispatch marker", 0, db => { db.prepare("UPDATE active_card_launches_v1 SET dispatch_at = '2026-01-02T03:00:00.001Z' WHERE attempt_id = ?").run(pairs[0].attemptId); }],
  ["the original Staffing tuple", 1, db => { db.prepare("INSERT OR REPLACE INTO staffing_admitted_tuple_v1 VALUES (?, ?)").run(pairs[1].attemptId, JSON.stringify({ ...admitted, other: true })); }],
  ["the settled Staffing receipt", 1, db => {
    db.prepare("UPDATE staffing_receipts_v1 SET outcome = ? WHERE attempt_id = ?").run(
      JSON.stringify({ attemptId: pairs[1].attemptId, status: "unknown", message: "A different receipt." }), pairs[1].attemptId);
  }],
];
it.each(movedDuringInventory)("sends no callback and counts no send when %s changed during the inventory read of an authorized retry", async (_name, index, change) => {
  const h = await setup();
  const pair = pairs[index];
  seedPair(h.db(), pair);
  if (index === 1) seedStaffing(h.db(), pair);
  h.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("timeout"); });
  expect(await h.close(pair)).toMatchObject({ status: "held", message: expect.stringMatching(/^settle_pending:/) });
  expect(h.record(pair)).toMatchObject({ state: "authorized", settle_sent: 1 });
  const calls = h.settleCalls();
  let moved = false;
  h.wb.list = async () => { if (!moved) { moved = true; change(h.db()); } return approvedList(); };
  const result = await h.close(pair);
  expect(moved).toBe(true);
  expect(result).toMatchObject({ status: "held", message: expect.stringMatching(/^(state_changed|binding_changed|staffing_evidence_changed):/) });
  expect(h.settleCalls()).toBe(calls);
  expect(h.record(pair)).toMatchObject({ state: "authorized", settle_sent: 1, closed_at: null });
});

// The alternate card-key arm of the quiet-card read is qualified by the project, like the authorized start fence; exact task ids always match.
it("lets the approved close proceed past a same-key row of another task in another project, and holds on the same row in the same project", async () => {
  const other = await setup();
  seedPair(other.db(), pairs[0]);
  seedRow(other.db(), "ordinary:other-project", { task_id: "task_other", card_key: pairs[0].cardKey, bb_project_id: "proj_elsewhere", phase: "dispatching" });
  expect(await other.close(pairs[0])).toMatchObject({ status: "closed" });

  const same = await setup();
  seedPair(same.db(), pairs[0]);
  seedRow(same.db(), "ordinary:same-project", { task_id: "task_other", card_key: pairs[0].cardKey, bb_project_id: PROJECT, phase: "dispatching" });
  const state = snapshot(same);
  expect(await same.close(pairs[0])).toMatchObject({ status: "held", message: expect.stringMatching(/^admission_active:/) });
  expect(snapshot(same)).toBe(state);
  expect(same.settleCalls()).toBe(0);

  const task = await setup();
  seedPair(task.db(), pairs[0]);
  seedRow(task.db(), "ordinary:same-task", { task_id: taskOf(pairs[0]), card_key: "EXA-other", bb_project_id: "proj_elsewhere", phase: "dispatching" });
  expect(await task.close(pairs[0])).toMatchObject({ status: "held", message: expect.stringMatching(/^admission_active:/) });
});

// The refusal time is the moment the exact branded answer arrived, kept in memory across the inventory read; it is persisted only if that read
// succeeds and the guarded refusal applies, and never takes a later clock.
it("stores the refusal time of the branded answer, not the later clock of the delayed inventory read", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-02T08:00:00.000Z"));
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  h.harness.sdk.stub("plugins.callRpc", async () => heldReply);
  let reads = 0;
  h.wb.list = async () => {
    // The third read is the one after the settle answered.
    if (++reads === 3) vi.setSystemTime(new Date("2026-01-02T08:45:00.000Z"));
    return approvedList();
  };
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", message: expect.stringMatching(/^settle_pending: Work Board refused/) });
  expect(reads).toBe(3);
  expect(h.record(pairs[0])).toMatchObject({ state: "refused", refused_at: "2026-01-02T08:00:00.000Z" });
});

it("persists nothing from a branded answer when the delayed inventory read fails, and takes the time of the answer that is acted on", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-02T08:00:00.000Z"));
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  h.harness.sdk.stub("plugins.callRpc", async () => heldReply);
  let reads = 0;
  h.wb.list = async () => {
    if (++reads === 3) { vi.setSystemTime(new Date("2026-01-02T08:45:00.000Z")); throw new Error("inventory down"); }
    return approvedList();
  };
  const first = await h.close(pairs[0]);
  expect(first).toMatchObject({ status: "held", retryable: true, message: expect.stringMatching(/^wb_version_unreadable: The settle was sent/) });
  expect(h.record(pairs[0])).toMatchObject({ state: "authorized", settle_sent: 1, refused_at: null });
  // The replay's own branded answer is observed later and is the one that is acted on.
  vi.setSystemTime(new Date("2026-01-02T09:00:00.000Z"));
  h.wb.list = async () => approvedList();
  expect(await h.close(pairs[0])).toMatchObject({ status: "held", message: expect.stringMatching(/^settle_pending: Work Board refused/) });
  expect(h.record(pairs[0])).toMatchObject({ state: "refused", refused_at: "2026-01-02T09:00:00.000Z" });
});

// After a branded refusal the next send pins the evidence it read; the check before the send and the finalization use that updated record.
it("pins the new checked Staffing evidence of a re-sent close, finishes on it, and refuses an invalid change between the sends", async () => {
  const { h, pair } = await refusedClose(true);
  const first = JSON.parse(h.record(pair)!.staffing);
  // A valid receipt that still matches the admitted tuple, but not byte for byte the one the refused send read.
  h.db().prepare("UPDATE staffing_receipts_v1 SET outcome = ? WHERE attempt_id = ?").run(
    JSON.stringify({ attemptId: pair.attemptId, status: "unknown", message: "The launch may have started, as re-read." }), pair.attemptId);
  h.harness.sdk.stub("plugins.callRpc", async () => releasedReceipt(pair));
  const resent = await h.close(pair);
  expect(resent, JSON.stringify(resent)).toMatchObject({ status: "closed" });
  const record = h.record(pair)!;
  const next = JSON.parse(record.staffing);
  expect(next.receiptDigest).toMatch(/^[0-9a-f]{64}$/);
  expect(next.receiptDigest).not.toBe(first.receiptDigest);
  expect(JSON.parse(record.history)).toEqual([expect.objectContaining({ seq: 1, ended: "refused", staffing: expect.objectContaining({ receiptDigest: first.receiptDigest }) })]);
  expect(h.row(pair)).toMatchObject({ phase: "released", childId: pair.childId });
  expect(h.receipt(pair)).toMatchObject({ status: "started", attachment: "pending" });

  const bad = await refusedClose(true);
  bad.h.db().prepare("UPDATE staffing_receipts_v1 SET phase = 'admission' WHERE attempt_id = ?").run(bad.pair.attemptId);
  const calls = bad.h.settleCalls();
  const state = snapshot(bad.h);
  expect(await bad.h.close(bad.pair)).toMatchObject({ status: "held", retryable: false });
  expect(bad.h.settleCalls()).toBe(calls);
  expect(snapshot(bad.h)).toBe(state);
});

// `verify` reads the decision again after the inventory await and answers from its current state.
it("answers verify from the decision as it stands after the inventory read: fresh checks when a refusal was recorded meanwhile, closed when it finished", async () => {
  const afterUpdate: Record<string, string> = {};
  const refuseDuringRead = (h: Awaited<ReturnType<typeof setup>>, pair: Pair, name = "") => {
    h.wb.list = async () => {
      h.db().prepare("UPDATE active_card_operator_close_v1 SET state = 'refused', settle_sent = 0, refused_at = '2026-01-02T03:00:20.000Z' WHERE attempt_id = ?").run(pair.attemptId);
      afterUpdate[name] = snapshot(h);
      return approvedList();
    };
  };
  // A refusal recorded during the await: the stale authorized record must not answer; the host and card are read again.
  const fresh = await setup();
  seedPair(fresh.db(), pairs[0]);
  fresh.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("timeout"); });
  expect(await fresh.close(pairs[0])).toMatchObject({ status: "held", message: expect.stringMatching(/^settle_pending:/) });
  const hostReads = () => fresh.harness.sdk.callsTo("threads.get").length;
  const before = hostReads();
  refuseDuringRead(fresh, pairs[0]);
  expect(await fresh.close(pairs[0], { phase: "verify" })).toMatchObject({ status: "verified", dispatchAt: DISPATCHED });
  expect(hostReads()).toBeGreaterThan(before);
  expect(fresh.record(pairs[0])).toMatchObject({ state: "refused", settle_sent: 0 });

  // The same interleaving with a child that became visible again is not verified.
  const visible = await setup();
  seedPair(visible.db(), pairs[0]);
  visible.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("timeout"); });
  expect(await visible.close(pairs[0])).toMatchObject({ status: "held" });
  visible.harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: pairs[0].childId, projectId: PROJECT }));
  refuseDuringRead(visible, pairs[0], "visible");
  expect(await visible.close(pairs[0], { phase: "verify" })).toMatchObject({ status: "held", message: expect.stringMatching(/^child_visible:/) });
  expect(snapshot(visible)).toBe(afterUpdate.visible);

  // A close that finished during the await is answered as closed, with no write.
  const done = await setup();
  seedPair(done.db(), pairs[0]);
  done.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("timeout"); });
  expect(await done.close(pairs[0])).toMatchObject({ status: "held" });
  done.wb.list = async () => {
    done.db().prepare("UPDATE active_card_operator_close_v1 SET state = 'closed', closed_at = '2026-01-02T03:00:30.000Z' WHERE attempt_id = ?").run(pairs[0].attemptId);
    return approvedList();
  };
  const inner = done.wb.list;
  done.wb.list = async () => { const answer = await inner(); afterUpdate.done = snapshot(done); return answer; };
  expect(await done.close(pairs[0], { phase: "verify" })).toMatchObject({ status: "closed", dispatchAt: DISPATCHED });
  expect(snapshot(done)).toBe(afterUpdate.done);
});

// `verify` reads the decision again after the child host await, before it evaluates the launch row or answers.
const claimRecord = (h: Awaited<ReturnType<typeof setup>>, fields: Record<string, unknown> = {}) => {
  const row = { attempt_id: pairs[0].attemptId, reservation_id: pairs[0].reservationId, local_id: localIdOf(pairs[0]), state: "authorized",
    decision_id: DECISION.decisionId, decision_revision: 2, option_id: DECISION.optionId, operator: OPERATOR, task_id: taskOf(pairs[0]),
    card_key: pairs[0].cardKey, work_board_project_id: "tracker", bb_project_id: PROJECT, parent_thread_id: PARENT, role: "executor",
    child_id: pairs[0].childId, facts: "{}", observed: "{}", staffing: null, authorized_at: "2026-01-02T03:00:09.000Z", dispatch_at: DISPATCHED, ...fields };
  h.db().prepare(`INSERT INTO active_card_operator_close_v1 (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
};

it.each([
  ["another operator claims", { operator: "thr_winner" }, { status: "held", retryable: false, message: expect.stringMatching(/^grant_spent:/) }],
  ["the same operator authorizes", {}, { status: "verified", dispatchAt: DISPATCHED }],
  ["the same operator completes", { state: "closed", closed_at: "2026-01-02T03:00:10.000Z" }, { status: "closed", dispatchAt: DISPATCHED }],
  ["the same operator completes on a marker the request does not name", { state: "closed", closed_at: "2026-01-02T03:00:10.000Z", dispatch_at: "2026-01-02T03:00:00.001Z" },
    { status: "held", retryable: false, message: expect.stringMatching(/^binding_changed:/) }],
])("answers verify from the decision as it stands when %s while the child host read is paused", async (_name, fields, expected) => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  let afterInsert = "";
  let paused = false;
  h.harness.sdk.stub("threads.list", async () => {
    if (!paused) { paused = true; claimRecord(h, fields); afterInsert = snapshot(h); }
    return [];
  });
  expect(await h.close(pairs[0], { phase: "verify" })).toMatchObject(expected);
  expect(paused).toBe(true);
  // Read-only: the interleaved claim is the only change, and nothing was sent.
  expect(snapshot(h)).toBe(afterInsert);
  expect(h.settleCalls()).toBe(0);
});

it("answers verify of a refused decision from its current state when the same operator re-authorizes it while the child host read is paused", async () => {
  const { h, pair } = await refusedClose();
  let afterUpdate = "";
  let paused = false;
  h.harness.sdk.stub("threads.list", async () => {
    if (!paused) {
      paused = true;
      h.db().prepare("UPDATE active_card_operator_close_v1 SET state = 'authorized', settle_sent = 1 WHERE attempt_id = ?").run(pair.attemptId);
      afterUpdate = snapshot(h);
    }
    return [];
  });
  expect(await h.close(pair, { phase: "verify" })).toMatchObject({ status: "verified", dispatchAt: DISPATCHED });
  expect(snapshot(h)).toBe(afterUpdate);
});

it("keeps ordinary fresh authorizations and the closed replay unchanged", async () => {
  const h = await setup();
  seedPair(h.db(), pairs[0]);
  expect(await h.close(pairs[0], { phase: "verify" })).toMatchObject({ status: "verified", dispatchAt: DISPATCHED });
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed" });
  const state = snapshot(h);
  const calls = h.settleCalls();
  expect(await h.close(pairs[0], { phase: "verify" })).toMatchObject({ status: "closed" });
  expect(await h.close(pairs[0])).toMatchObject({ status: "closed" });
  expect(snapshot(h)).toBe(state);
  expect(h.settleCalls()).toBe(calls);
});
