import { archivePlanOf, createPlanStore, hasGateFacts } from "../plans/store";
import { createPlanNoteStore } from "../plans/notes";
import { contextPackHistory } from "../context-pack/store";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { readDod } from "../dod/store";
import { readExemption } from "../plan-exemption/record";
import { createRecapNoteStore } from "../plans/recap-notes";
import { questionSchema } from "../shared/contract";
import { prLinkSchema } from "../shared/git-sync";
import { safeDisplayName } from "../shared/secret-guard";
import { customCatalog } from "../session-roles/catalog";
import { captureStaffingProject } from "./staffing/archive";
import { archiveTaskSchema, jsonText } from "./contract";
import { validateDodJournal } from "./dod-replay";
import { normalizeDodItems } from "../dod/text";
import { dodOrdinaryBytes } from "./legacy-normalization";

/** Measure the ordinary record of this card only, inside its write transaction. */
function cardRecord(bb: BbPluginApi, store: TasksApiStore, taskId: string, whole: boolean) {
  const db = bb.storage.database();
  const task = store.tasks.getTask(taskId);
  if (!task) throw new Error("Cannot measure a missing card");
  const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
  const links = db.prepare<[string], { payload: string }>("SELECT payload FROM task_pr_links WHERE task_id=? ORDER BY identity").all(taskId).map(row => prLinkSchema.parse(JSON.parse(row.payload)));
  const questions = db.prepare<[string], { payload: string }>("SELECT q.payload FROM task_questions q WHERE q.task_id=? AND NOT EXISTS (SELECT 1 FROM plan_iteration_holds h WHERE h.question_id=q.id) ORDER BY q.id").all(taskId).map(row => questionSchema.parse(JSON.parse(row.payload)));
  const comments = store.tasks.listComments(taskId).sort(byId);
  const journalIds = db.prepare<[string], { id: string }>("SELECT id FROM comments WHERE task_id=? AND kind='system' AND body LIKE 'Definition of done %' ORDER BY CASE WHEN dod_order IS NULL THEN 0 ELSE 1 END,dod_order,rowid").all(taskId).map(row => row.id);
  const dod = readDod(db, taskId);
  const staffing = captureStaffingProject(db, task.projectId, taskId).get(taskId);
  const recapNotes = createRecapNoteStore(db, store.tasks).capture(taskId);
  const exemption = readExemption(db, taskId);
  const roles = customCatalog(db, task.projectId) !== null || !!db.prepare<[string]>("SELECT 1 FROM task_threads th JOIN tasks t ON t.id=th.task_id WHERE t.project_id=? AND th.role IS NOT NULL LIMIT 1").get(task.projectId) || !!db.prepare<[string]>("SELECT 1 FROM task_retired_leads th JOIN tasks t ON t.id=th.task_id WHERE t.project_id=? LIMIT 1").get(task.projectId);
  const named = <T extends { title: string; presetName: string | null }>(link: T): T => ({ ...link, title: safeDisplayName(link.title) as string, presetName: safeDisplayName(link.presetName) as string | null });
  const threads = store.tasks.listTaskThreads(taskId).map(({ role, historicalLead, ...thread }) => named(roles ? { ...thread, role, historicalLead } : thread)).sort(byId);
  const retired = store.tasks.listRetiredLeads(taskId).map(named).sort(byId);
  const attachments = [...store.tasks.listAttachmentsForTask(taskId), ...store.tasks.listAttachmentsForTaskComments(taskId)].sort(byId).map(({ blobPath: _path, ...attachment }) => ({ ...attachment, sha256: "0".repeat(64) }));
  const ids = (sql: string) => db.prepare<[string], { id: string }>(sql).all(taskId).map(row => row.id);
  const aliases = db.prepare<[string], { prefix: string; number: number }>("SELECT prefix,number FROM task_key_aliases WHERE task_id=? ORDER BY prefix,number").all(taskId);
  const hasPlan = !!db.prepare<[string]>("SELECT 1 FROM task_plans WHERE task_id=?").get(taskId);
  const plans = whole ? createPlanStore(db, store.tasks) : null;
  const plan = plans?.capture(taskId) ?? null;
  const packs = whole ? contextPackHistory(db, taskId) : [];
  const record = {
    activityHistory: !!db.prepare<[string]>("SELECT 1 FROM task_activity_history WHERE task_id=?").get(taskId),
    dependencies: ids("SELECT blocking_task_id AS id FROM task_dependencies WHERE task_id=? ORDER BY blocking_task_id"),
    related: ids("SELECT related_task_id AS id FROM task_relations WHERE task_id=? ORDER BY related_task_id"),
    pullRequests: links,
    task: { ...task, progressKind: task.progressKind ?? undefined, labelIds: store.tasks.listTaskLabels(taskId).map(link => link.labelId).sort() },
    comments,
    ...(dod ? { definitionOfDone: { ...dod, journalIds } } : {}),
    questions,
    ...(whole ? {
      plan: archivePlanOf(plan ?? undefined, hasGateFacts(plan), true),
      planNotes: createPlanNoteStore(db, store.tasks, plans!.head).capture(taskId),
      planReviews: plans!.captureReviews(taskId),
      ...(packs.length ? { contextPacks: packs } : {}),
    } : !hasPlan ? { plan: null, planNotes: [], planReviews: [] } : {}),
    ...(recapNotes.length ? { recapNotes } : {}),
    ...(staffing ? { staffing } : {}),
    attachments, threads,
    ...(retired.length ? { retiredLeads: retired } : {}),
    ...(exemption ? { planExemption: exemption } : {}), aliases,
  };
  const parsed = archiveTaskSchema.parse(record);
  if (parsed.definitionOfDone) {
    const values = parsed.definitionOfDone.items.map(item => item.text);
    if (JSON.stringify(normalizeDodItems(values)) !== JSON.stringify(values)) throw new Error("Definition of done text is not normalized");
    const byId = new Map(parsed.comments.map(comment => [comment.id, comment]));
    if (parsed.definitionOfDone.journalIds.some(id => !byId.has(id))) throw new Error("Definition of done journal is incomplete");
    validateDodJournal(parsed.definitionOfDone.journalIds.map(id => byId.get(id)!), parsed.definitionOfDone.items);
  }
  return parsed;
}

export function cardOrdinaryBytes(bb: BbPluginApi, store: TasksApiStore, taskId: string): number {
  const parsed = cardRecord(bb, store, taskId, false);
  return parsed.definitionOfDone ? dodOrdinaryBytes(parsed) : Buffer.byteLength(jsonText(parsed));
}

/** Measure only this card, in its write transaction, in canonical archive form. */
export function assertContextPackRecordBudget(bb: BbPluginApi, store: TasksApiStore, taskId: string): void {
  if (!bb.storage.database().prepare<[string]>("SELECT 1 FROM task_context_pack_versions WHERE task_id=? LIMIT 1").get(taskId)) return;
  if (Buffer.byteLength(jsonText(cardRecord(bb, store, taskId, true))) > 8 * 1024 * 1024)
    throw new Error("Context Pack would exceed the 8 MiB whole-record archive size limit");
}

export function assertCardOrdinaryBudget(bb: BbPluginApi, store: TasksApiStore, taskId: string): void {
  if (cardOrdinaryBytes(bb, store, taskId) > 2 * 1024 * 1024) throw new Error("Definition of done exceeds the card's ordinary archive size limit");
}
