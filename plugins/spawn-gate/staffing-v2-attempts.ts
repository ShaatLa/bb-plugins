import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { startV2Output, type StaffingBindingV2 } from "./staffing-v2-wire";

type Outcome = z.infer<typeof startV2Output>;
type Started = Extract<Outcome, { status: "started" }>;
type Phase = "checking" | "admission" | "settled";
type Attempt = { kind: StaffingBindingV2["kind"]; phase: Phase; outcome: Outcome; storedOutcome: string };

export function createStaffingV2Attempts(db: ReturnType<BbPluginApi["storage"]["database"]>) {
  db.exec(`CREATE TABLE IF NOT EXISTS staffing_receipts_v2 (
    attempt_id TEXT PRIMARY KEY, kind TEXT NOT NULL, phase TEXT NOT NULL, outcome TEXT NOT NULL,
    dispatch TEXT
  )`);
  const read = db.prepare<[string], { kind: Attempt["kind"]; phase: Phase; outcome: string; dispatch: string | null }>(
    "SELECT kind, phase, outcome, dispatch FROM staffing_receipts_v2 WHERE attempt_id = ?");
  const insert = db.prepare(`INSERT OR IGNORE INTO staffing_receipts_v2 (attempt_id, kind, phase, outcome)
    VALUES (?, ?, 'checking', ?)`);
  const open = db.prepare(`UPDATE staffing_receipts_v2 SET phase = 'checking', outcome = ?
    WHERE attempt_id = ? AND phase = 'settled' AND dispatch IS NULL AND outcome = ?`);
  const update = db.prepare(`UPDATE staffing_receipts_v2 SET phase = ?, outcome = ?,
    dispatch = COALESCE(dispatch, ?) WHERE attempt_id = ? AND phase = ? AND outcome = ?`);
  const unsettled = db.prepare<[], { attempt_id: string }>(
    "SELECT attempt_id FROM staffing_receipts_v2 WHERE phase IN ('checking', 'admission')");

  const pendingReceipts = db.prepare<[], { attempt_id: string }>(`SELECT attempt_id FROM staffing_receipts_v2
    WHERE json_extract(outcome, '$.status') = 'unknown' OR
      (json_extract(outcome, '$.status') = 'started' AND json_extract(outcome, '$.attachment') <> 'confirmed')`);

  function get(attemptId: string): Attempt | undefined {
    const row = read.get(attemptId);
    if (!row) return;
    return { kind: row.kind, phase: row.phase, outcome: startV2Output.parse(JSON.parse(row.outcome)), storedOutcome: row.outcome };
  }

  function transition(previous: Attempt, phase: Phase, next: Outcome, dispatch: unknown = null) {
    if (previous.outcome.attemptId !== next.attemptId ||
        (previous.outcome.claimDigest && previous.outcome.claimDigest !== next.claimDigest)) {
      throw new Error("Cannot change an accepted staffing attempt binding.");
    }
    const validated = startV2Output.parse(next);
    return !!update.run(phase, JSON.stringify(validated), dispatch === null ? null : JSON.stringify(dispatch),
      validated.attemptId, previous.phase, previous.storedOutcome).changes;
  }

  function recoverCold(confirmedNoStart: (attemptId: string) => boolean) {
    // A cold checking attempt may already have reserved a Work Board slot.
    // Only affirmative evidence from the correlated launch journal releases it.
    for (const { attempt_id: attemptId } of unsettled.all()) {
      const row = get(attemptId);
      if (!row || row.phase === "settled") continue;
      const { claimDigest } = row.outcome;
      const result: Outcome = (claimDigest !== null || row.phase !== "checking") && !confirmedNoStart(attemptId)
        ? { attemptId, claimDigest, status: "unknown", message: "Reconcile this attempt before requesting a replacement." }
        : { attemptId, claimDigest, status: "refused", reasonCode: "gate_refused",
          message: "Spawn Gate confirmed no child was started." };
      transition(row, "settled", result);
    }
  }

  function acquire(attemptId: string, kind: Attempt["kind"], retry: boolean) {
    const pending = { attemptId, claimDigest: null, status: "in_progress" } as const;
    if (insert.run(attemptId, kind, JSON.stringify(pending)).changes) return true;
    const row = get(attemptId);
    if (!row || row.kind !== kind || !retry ||
      (row.outcome.status !== "held" && !(row.outcome.status === "refused" && row.outcome.claimDigest === null))) return false;
    return !!open.run(JSON.stringify({ ...pending, claimDigest: row.outcome.claimDigest }),
      attemptId, row.storedOutcome).changes;
  }

  function advanceAttachment(attemptId: string, threadId: string, attachment: Started["attachment"]) {
    const row = get(attemptId);
    if (row?.outcome.status !== "started" || row.outcome.threadId !== threadId) return false;
    const order = ["pending", "unconfirmed", "confirmed"];
    if (order.indexOf(attachment) <= order.indexOf(row.outcome.attachment)) return false;
    return transition(row, "settled", { ...row.outcome, attachment });
  }

  return { get, acquire, transition, recoverCold, advanceAttachment,
    pending: () => pendingReceipts.all().map(row => row.attempt_id),
    dispatch: (attemptId: string): unknown => {
      const value = read.get(attemptId)?.dispatch;
      return value ? JSON.parse(value) : undefined;
    } };
}
