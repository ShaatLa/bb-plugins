import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it } from "vitest";
import { createActiveCardLedger, type ActiveCardPhase } from "./active-card-ledger";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); });

const binding = (localId: string, taskId = "task", requestDigest = "digest") => ({ localId, attemptId: localId, taskId, bbProjectId: "proj_example",
  parentThreadId: "thr_parent", role: "executor", requestDigest, cardKey: "EXA-1", sourceBranch: "main", sourceCommit: "a".repeat(40) });

function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate" });
  cleanup.push(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  const statements: string[] = [];
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => { statements.push(sql); return prepare(sql); }) as typeof db.prepare;
  const ledger = createActiveCardLedger(db);
  const inPhase = (localId: string, taskId: string, phase: ActiveCardPhase, requestDigest = "digest") => {
    ledger.bind(binding(localId, taskId, requestDigest));
    db.prepare("UPDATE active_card_launches_v1 SET phase = ? WHERE local_id = ?").run(phase, localId);
  };
  return { db, ledger, inPhase, statements, prepare };
}

const ids = (rows: { localId: string }[]) => rows.map(row => row.localId);
const phases: ActiveCardPhase[] = ["reserve_pending", "off", "reserved", "dispatching", "unknown", "child_confirmed", "attached", "released", "no_start"];

it("selects the same attempts of every state, in insertion order for recovery", () => {
  const f = setup();
  // Inserted against the index order, so only ORDER BY rowid can return them like this.
  for (const phase of [...phases].reverse()) f.inPhase(phase, `task_${phase}`, phase);
  expect(ids(f.ledger.pending())).toEqual(["no_start", "child_confirmed", "unknown", "dispatching"]);
  expect(ids(f.ledger.preDispatch()).sort()).toEqual(["off", "reserved"]);
  expect(phases.filter(phase => f.ledger.unresolved(`task_${phase}`, "another"))).toEqual(["off", "reserved", "dispatching", "unknown", "child_confirmed"]);
});

it("reuses the latest reserve_pending attempt of the same request only, and blocks a competing start", () => {
  const f = setup();
  f.inPhase("first", "task", "reserve_pending");
  f.inPhase("second", "task", "reserve_pending");
  f.inPhase("other_request", "task", "reserve_pending", "other");
  f.inPhase("finished", "task", "attached");
  expect(f.ledger.findPending("task", "digest")?.localId).toBe("second");
  expect(f.ledger.findPending("task", "other")?.localId).toBe("other_request");
  expect(f.ledger.findPending("task_other", "digest")).toBeUndefined();
  expect(f.ledger.unresolved("task", "second")).toBeUndefined();
  expect(f.ledger.recordAdmission("second", "reservation", binding("second"))).toBe(true);
  expect(f.ledger.unresolved("task", "first")?.localId).toBe("second");
  expect(f.ledger.refusedBeforeReserve("first")).toBe(true);
});

it("answers the launch lookups without reading attached or released history, also on an existing database", () => {
  const f = setup();
  f.inPhase("old", "task", "attached");
  f.db.exec("DROP INDEX active_card_launches_unfinished");
  f.statements.length = 0;
  const ledger = createActiveCardLedger(f.db);
  expect(ledger.get("old")).toMatchObject({ phase: "attached" });
  ledger.findPending("task", "digest");
  const lookups = f.statements.filter(sql => /FROM active_card_launches_v1\s+WHERE (task_id = \? AND (local_id|request_digest)|phase IN)/.test(sql));
  expect(lookups).toHaveLength(4);
  for (const sql of lookups) {
    const plan = f.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.split("?").length - 1).fill("x")) as { detail: string }[];
    expect(plan.map(step => step.detail).join("; "), sql).toMatch(/^SEARCH active_card_launches_v1 USING INDEX active_card_launches_unfinished/);
  }
});

it("forgets the gate mark once the admission is recorded, whether the launch then ends with a child or without", () => {
  const f = setup();
  for (const [localId, reservationId] of [["reserved", "reservation"], ["off", null]] as const) {
    f.ledger.bind(binding(localId, `task_${localId}`));
    expect(f.ledger.unresolved(`task_${localId}`, localId)).toBeUndefined();
    expect(f.ledger.passedGateThisActivation(localId)).toBe(true);
    expect(f.ledger.recordAdmission(localId, reservationId, binding(localId))).toBe(true);
    expect(f.ledger.passedGateThisActivation(localId)).toBe(false);
    expect(f.ledger.refusedBeforeReserve(localId)).toBe(false);
  }
});

it("keeps the gate mark while the reservation may still be in flight", () => {
  const f = setup();
  f.ledger.bind(binding("attempt"));
  f.ledger.unresolved("task", "attempt");
  // A retry is refused by a competitor: the earlier reserve call may still be pending, so it is not marked unsubmitted.
  f.inPhase("competitor", "task", "unknown");
  expect(f.ledger.unresolved("task", "attempt")?.localId).toBe("competitor");
  expect(f.ledger.refusedBeforeReserve("attempt")).toBe(false);
  expect(f.ledger.passedGateThisActivation("attempt")).toBe(true);
  // An admission write that is rolled back leaves the row in reserve_pending.
  expect(() => f.db.transaction(() => {
    f.ledger.recordAdmission("attempt", "reservation", binding("attempt"));
    throw new Error("rolled back");
  })()).toThrow("rolled back");
  expect(f.ledger.get("attempt")).toMatchObject({ phase: "reserve_pending" });
  expect(f.ledger.passedGateThisActivation("attempt")).toBe(true);
});

it("marks nothing for an attempt refused before reserve, and history outlives a restart", () => {
  const f = setup();
  f.inPhase("competitor", "task", "unknown");
  f.ledger.bind(binding("refused"));
  f.ledger.unresolved("task", "refused");
  expect(f.ledger.passedGateThisActivation("refused")).toBe(false);
  const restarted = createActiveCardLedger(f.db);
  expect(restarted.refusedBeforeReserve("refused")).toBe(true);
  expect(restarted.passedGateThisActivation("refused")).toBe(false);
  expect(ids(restarted.pending())).toEqual(["competitor"]);
  expect(restarted.opened().rowid).toBe(2);
});
