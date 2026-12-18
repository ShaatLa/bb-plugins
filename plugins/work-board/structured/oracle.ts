import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TaskQuestion } from "../shared/contract";
import { isSideChatShapedThread } from "../shared/side-chat";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Binding = { bb_project_id: string; thread_id: string; mode: "test" };
export type OracleSnapshot = { trackerId: string; binding: Binding; text: string };
const chains = new Map<string, Promise<void>>();
export const ORACLE_PREFIX = "[bb message from plugin:work-board]\n\n[work-board:oracle-question:v1]\n";

export function captureOracle(db: Database, question: TaskQuestion): OracleSnapshot | undefined {
  try {
  if (question.kind !== "decision" || question.answeredBy) return;
  const card = db.prepare<[string], { id: string; title: string; trackerId: string; key: string }>(
    "SELECT t.id, t.title, t.project_id AS trackerId, p.prefix || '-' || t.number AS key FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?"
  ).get(question.taskId);
  if (!card) return;
  const binding = db.prepare<[string], Binding>("SELECT bb_project_id, thread_id, mode FROM oracle_settings WHERE tracker_id=? AND thread_id IS NOT NULL").get(card.trackerId);
  if (!binding) return;
  const text = ORACLE_PREFIX + JSON.stringify({ cardId: card.id, cardKey: card.key, cardTitle: card.title, questionId: question.id, revision: question.revision, askedByThread: question.askedByThread ?? null, mode: "test", prompt: question.prompt, steps: question.steps, selectionMode: question.mode, allowOther: question.allowOther, options: question.options.map(o => ({ id: o.id, label: o.label, recommended: o.recommended ?? false })), answerInstructions: null });
  return { trackerId: card.trackerId, binding, text };
  } catch { console.warn(`oracle_capture_failed question=${question.id}`); return undefined; }
}

export function dispatchOracle(bb: BbPluginApi, snapshot: OracleSnapshot | undefined): void {
  if (!snapshot) return;
  const { binding, trackerId, text } = snapshot;
  const prior = chains.get(binding.thread_id) ?? Promise.resolve();
  const next = prior.then(async () => {
    let thread: Awaited<ReturnType<typeof bb.sdk.threads.get>>;
    try { thread = await bb.sdk.threads.get({ threadId: binding.thread_id }); }
    catch (error) {
      const cause = typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found" ? "not_found" : "unavailable";
      bb.log.warn(`oracle_lookup_${cause} tracker=${trackerId} thread=${binding.thread_id}`);
      return;
    }
    try {
      if (!thread || thread.id !== binding.thread_id || thread.projectId !== binding.bb_project_id || thread.deletedAt != null || thread.archivedAt != null || thread.status === "stopping" || isSideChatShapedThread(thread)) { bb.log.warn(`oracle_lookup_unusable tracker=${trackerId} thread=${binding.thread_id}`); return; }
      const current = bb.storage.database().prepare<[string], Binding>("SELECT bb_project_id, thread_id, mode FROM oracle_settings WHERE tracker_id=?").get(trackerId);
      if (!current || current.thread_id !== binding.thread_id || current.bb_project_id !== binding.bb_project_id || current.mode !== binding.mode) return;
      await bb.sdk.threads.send({ threadId: binding.thread_id, originPluginId: bb.pluginId, mode: "queue-if-active", input: [{ type: "text", text, mentions: [] }] });
    } catch { bb.log.warn(`oracle_send_failed tracker=${trackerId} thread=${binding.thread_id}`); }
  });
  chains.set(binding.thread_id, next);
  void next.finally(() => { if (chains.get(binding.thread_id) === next) chains.delete(binding.thread_id); });
}
