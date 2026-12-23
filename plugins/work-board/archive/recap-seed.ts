// Test data only: Work Board no longer writes Overviews, so the archive tests put saved ones straight into the database.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createUlid } from "../db/store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** The next saved Overview revision of a plan, as the removed `plan recap` command stored it. */
export function seedRecap(db: Database, taskId: string, body: string, by = "agent (thr_example)"): void {
  db.prepare("UPDATE task_plans SET recap_body = ?, recap_revision = recap_revision + 1, recap_updated_at = ?, recap_updated_by = ? WHERE task_id = ?").run(body, new Date().toISOString(), by, taskId);
}

/** The owner read the current revision; `approved` also stores the explicit Approve of the former gate. */
export function seedRecapRead(db: Database, taskId: string, { approved = false, by = "Owner" } = {}): void {
  const now = new Date().toISOString();
  db.prepare("UPDATE task_plans SET recap_ack_revision = recap_revision, recap_ack_body = recap_body, recap_ack_at = ?, recap_ack_by = ?, recap_first_ack_at = COALESCE(recap_first_ack_at, ?) WHERE task_id = ?").run(now, by, now, taskId);
  if (approved) db.prepare("UPDATE task_plans SET recap_gate_approved_revision = recap_revision, recap_gate_approved_at = ?, recap_gate_approved_by = ? WHERE task_id = ?").run(now, by, taskId);
}

/** Two notes sent on revision 1, the first one answered, and the local receipt of that send. */
export function seedRecapNotes(db: Database, taskId: string): void {
  const now = new Date().toISOString();
  const insert = db.prepare(
    `INSERT INTO task_recap_notes (id, task_id, number, kind, exact, prefix, suffix, made_on_revision, body, state, sent_in_revision, sent_at, reply, reply_by, replied_at, addressed_in_revision, author_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, '.', 1, ?, ?, 1, ?, ?, ?, ?, ?, 'You', ?, ?)`,
  );
  insert.run(createUlid(), taskId, 1, "comment", "one table", "You get ", "Why one?", "addressed", now, "Shortened.", "agent (thr_plan)", now, 1, now, now);
  insert.run(createUlid(), taskId, 2, "remove", "the UI", "scope: ", "", "sent", now, null, null, null, null, now, now);
  db.prepare("INSERT INTO task_recap_send_receipts (task_id, key, outcome, delivery, created_at, updated_at) VALUES (?, 'example', '{}', 'sent', ?, ?)").run(taskId, now, now);
}
