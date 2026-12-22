import { rewriteLegacyAttachmentLinks } from "../shared/attachments";
import { journalProofId } from "./dod-replay";
import { archiveTaskSchema, jsonText, type ArchiveTask } from "./contract";
import { ordinaryBytes } from "./paging";

function normalizeLegacyTask(value: unknown, legacy: boolean): unknown {
  if (!legacy || !value || typeof value !== "object" || !("task" in value) ||
      !value.task || typeof value.task !== "object") return value;
  const task = value.task as Record<string, unknown>;
  delete task.executionTarget;
  delete task.requesterThreadId;
  if ("questions" in value && Array.isArray(value.questions)) {
    for (const question of value.questions) {
      if (!question || typeof question !== "object") continue;
      question.kind = "decision";
      question.askedByThread = null;
    }
  }
  return value;
}

export function parseArchiveJson(text: string, legacy = false, retainedProof: ReadonlySet<string> = new Set()): unknown {
  const value = JSON.parse(text);
  if (!value || typeof value !== "object" || (!("definitionOfDone" in value || "dod" in value || "contextPacks" in value) && !retainedProof.size))
    return normalizeLegacyTask(JSON.parse(rewriteLegacyAttachmentLinks(JSON.stringify(value))), legacy);
  const protectedIds = new Set<string>(value.definitionOfDone?.journalIds ?? []);
  for (const id of retainedProof) protectedIds.add(id);
  for (const comment of value.comments ?? []) if (protectedIds.has(comment.id)) {
    const proof = journalProofId(comment.body);
    if (proof) protectedIds.add(proof);
  }
  const protectedFields = new Map<string, unknown>();
  for (const key of ["dod", "definitionOfDone", "contextPacks"]) if (key in value) {
    protectedFields.set(key, value[key]);
    delete value[key];
  }
  const comments = new Map<string, unknown>();
  for (const comment of value.comments ?? []) if (protectedIds.has(comment.id)) {
    comments.set(comment.id, comment);
  }
  const attachments = new Map<string, unknown>();
  for (const attachment of value.attachments ?? []) if (protectedIds.has(attachment.commentId)) {
    attachments.set(attachment.id, attachment);
  }
  const result = JSON.parse(rewriteLegacyAttachmentLinks(JSON.stringify(value)));
  for (const [key, field] of protectedFields) result[key] = field;
  result.comments = result.comments.map((comment: { id: string }) => comments.get(comment.id) ?? comment);
  result.attachments = result.attachments.map((attachment: { id: string }) => attachments.get(attachment.id) ?? attachment);
  return normalizeLegacyTask(result, legacy);
}

/** Project a record as it will be stored after import link normalization. */
export function normalizedArchiveTask(record: ArchiveTask): ArchiveTask {
  return archiveTaskSchema.parse(parseArchiveJson(jsonText(record)));
}

/** Count both the archive and its post-normalization form; neither may exceed the budget. */
export function dodOrdinaryBytes(record: ArchiveTask): number {
  return Math.max(ordinaryBytes(record), ordinaryBytes(normalizedArchiveTask(record)));
}
