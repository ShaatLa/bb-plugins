import { defineRpcContract } from "@get-bb/plugin-sdk";
import type { Database } from "better-sqlite3";
import { z } from "zod";
import { automationOn, type Config, type Proposal } from "./contract";
import { isOpen } from "./states";
import { assertNoSecretsInValue, SecretDetectedError } from "./secret-guard";
import type { Effect, Store } from "./store";

export const ownerNoticeMigration = `
CREATE TABLE IF NOT EXISTS owner_notice_snapshots (
  tick TEXT PRIMARY KEY, revision INTEGER NOT NULL, notice TEXT UNIQUE
);
CREATE TABLE IF NOT EXISTS owner_notice_attempts (
  notice TEXT NOT NULL, action TEXT NOT NULL, attempt TEXT NOT NULL, ok INTEGER NOT NULL, message TEXT NOT NULL,
  PRIMARY KEY(notice,action,attempt)
);
CREATE TABLE IF NOT EXISTS owner_notice_grace (
  project TEXT NOT NULL, proposal TEXT NOT NULL, obligation INTEGER NOT NULL, started INTEGER NOT NULL,
  PRIMARY KEY(project,proposal)
);
`;

const callback = "notice.action";
export const noticeActions = [
  { id: "assign-manager", label: "Assign manager", method: callback, input: { kind: "thread", label: "Manager" } },
  { id: "withdraw", label: "Withdraw proposal", method: callback, input: { kind: "text", label: "Reason" } },
] as const;
export const noticeSource = "process-journal";
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const callbackInput = z.object({
  noticeId: identifier, attemptId: z.uuid(), source: identifier, tickId: identifier, projectId: identifier,
  action: z.enum(["assign-manager", "withdraw"]), value: z.string().optional(),
}).strict();
export const noticeActionContract = defineRpcContract({
  [callback]: { input: callbackInput, output: z.object({ ok: z.boolean(), message: z.string().max(500) }) },
});
type Callback = z.infer<typeof callbackInput>;
type Outcome = { ok: boolean; message: string };
type Snapshot = { revision: number; notice: string | null };

export function createNoticeStore(db: Database) {
  const stage = (tickId: string, revision: number) => db.prepare(
    "INSERT OR IGNORE INTO owner_notice_snapshots(tick,revision) VALUES (?,?)",
  ).run(tickId, revision);
  const snapshot = (tickId: string) => db.prepare(
    "SELECT revision,notice FROM owner_notice_snapshots WHERE tick=?",
  ).get(tickId) as Snapshot | undefined;
  const bind = (tickId: string, noticeId: string) => {
    const saved = snapshot(tickId);
    if (!saved || (saved.notice !== null && saved.notice !== noticeId)) throw new Error("Notice receipt does not match its snapshot");
    if (saved.notice === null) db.prepare("UPDATE owner_notice_snapshots SET notice=? WHERE tick=?").run(noticeId, tickId);
  };
  const outcome = ({ noticeId, action, attemptId }: Callback): Outcome | undefined => {
    const row = db.prepare("SELECT ok,message FROM owner_notice_attempts WHERE notice=? AND action=? AND attempt=?")
      .get(noticeId, action, attemptId) as { ok: number; message: string } | undefined;
    return row && { ok: row.ok === 1, message: row.message };
  };
  const record = ({ noticeId, action, attemptId }: Callback, result: Outcome) => {
    db.prepare("INSERT INTO owner_notice_attempts VALUES (?,?,?,?,?)").run(noticeId, action, attemptId, Number(result.ok), result.message);
    return result;
  };
  const startGrace = (p: Proposal, at: number) => db.prepare(`
    INSERT INTO owner_notice_grace VALUES (?,?,?,?)
    ON CONFLICT(project,proposal) DO UPDATE SET obligation=excluded.obligation,started=excluded.started
  `).run(p.projectId, p.id, p.obligation, at);
  const escalationDue = (p: Proposal, due: number) => {
    const row = db.prepare("SELECT started FROM owner_notice_grace WHERE project=? AND proposal=? AND obligation=?")
      .get(p.projectId, p.id, p.obligation) as { started: number } | undefined;
    return row ? Math.max(due, row.started) : due;
  };
  return { stage, snapshot, bind, outcome, record, startGrace, escalationDue };
}

const ownerActor = "Owner via Agent Hub";
export type ManagerStatus = "active" | "archived" | "missing" | "wrong-project";

export function createNoticeActionHandler(
  store: Store,
  applicable: (p: Proposal, item: Effect, config: Config) => boolean,
  managerStatus: (projectId: string, threadId: string) => Promise<ManagerStatus>,
) {
  const { notices } = store;
  function target(i: Callback): Proposal | string {
    const item = store.effect(i.tickId);
    const snapshot = notices.snapshot(i.tickId);
    if (i.source !== noticeSource || item?.kind !== "ownerNotice" || item.project !== i.projectId || !snapshot
        || (snapshot.notice !== null && snapshot.notice !== i.noticeId)) return "This notice does not match a proposal escalation.";
    const p = store.findProposal(item.project, item.subject);
    if (!p || !isOpen(p.state)) return "This proposal is already closed or unavailable.";
    const config = store.config(p.projectId);
    if (!automationOn(config) || p.revision !== snapshot.revision || p.obligation !== item.obligation || !applicable(p, item, config)) {
      return "This escalation is stale. Open the proposal to see its current state.";
    }
    if (snapshot.notice === null) throw new Error("The notice receipt is still pending. Try again.");
    return p;
  }
  const finish = store.db.transaction((i: Callback, choice: { managerId?: string; reason?: string; refusal?: string }) => {
    const saved = notices.outcome(i);
    if (saved) return saved;
    const p = target(i);
    const refuse = (message: string) => notices.record(i, { ok: false, message });
    if (typeof p === "string") return refuse(p);
    if (choice.refusal) return refuse(choice.refusal);
    if (choice.managerId) {
      if (choice.managerId === p.managerId) return refuse("Choose a different session for the proposal manager.");
      const next = store.reassignFromNotice(p, choice.managerId, ownerActor);
      notices.startGrace(next, store.now());
      return notices.record(i, { ok: true, message: "Proposal manager reassigned." });
    }
    if (!choice.reason) return refuse("Enter a one-line reason of up to 500 characters.");
    store.changeState(p, { state: "withdrawn", reason: choice.reason }, ownerActor);
    return notices.record(i, { ok: true, message: "Proposal withdrawn." });
  }).immediate;

  return async (i: Callback) => {
    const saved = notices.outcome(i);
    if (saved) return saved;
    const p = target(i);
    if (typeof p === "string") return finish(i, {});
    if (i.action === "withdraw") {
      const reason = i.value?.trim();
      if (!reason || reason.length > 500 || /[\r\n\u2028\u2029]/u.test(reason)) return finish(i, {});
      try { assertNoSecretsInValue(reason, "withdrawal reason"); }
      catch (error) {
        if (!(error instanceof SecretDetectedError)) throw error;
        return finish(i, { refusal: "Remove sensitive content from the reason and try again." });
      }
      return finish(i, { reason });
    }
    const managerId = i.value;
    if (!managerId || !/^thr_[A-Za-z0-9_-]{1,196}$/.test(managerId)) {
      return finish(i, { refusal: "Choose an active session in the proposal's project." });
    }
    if (managerId === p.managerId) return finish(i, { refusal: "Choose a different session for the proposal manager." });
    const status = await managerStatus(p.projectId, managerId);
    return status === "active" ? finish(i, { managerId })
      : finish(i, { refusal: "Choose an active session in the proposal's project." });
  };
}
