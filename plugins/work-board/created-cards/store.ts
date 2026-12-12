import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Task, TasksStore } from "../db";
import { isClosedStatus } from "../shared/workflow-policy";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** A refusal the tools show to the caller; anything else is a bug and is shown as an error too, but never as a rule. */
export class Refusal extends Error {}

export interface Provenance {
  id: string; sourceId: string; targetId: string; projectId: string; creatorThreadId: string; sourceTenure: string; createdAt: string;
  voidedAt: string | null; targetLeadUsedAt: string | null; claimThreadId: string | null; claimTenure: string | null; claimedAt: string | null;
}
interface ProvenanceRow {
  id: string; source_id: string; target_id: string; project_id: string; creator_thread_id: string; source_tenure: string; created_at: string;
  voided_at: string | null; target_lead_used_at: string | null; claim_thread_id: string | null; claim_tenure: string | null; claimed_at: string | null;
}
const provenanceOf = (row: ProvenanceRow): Provenance => ({
  id: row.id, sourceId: row.source_id, targetId: row.target_id, projectId: row.project_id, creatorThreadId: row.creator_thread_id, sourceTenure: row.source_tenure, createdAt: row.created_at,
  voidedAt: row.voided_at, targetLeadUsedAt: row.target_lead_used_at, claimThreadId: row.claim_thread_id, claimTenure: row.claim_tenure, claimedAt: row.claimed_at,
});

/** The session in a card's one active lead slot and the id of its term there; the triggers on `task_threads` keep it, so every writer rotates it. */
export function leadTenure(db: Database, taskId: string): { threadId: string; tenure: string } | undefined {
  const row = db.prepare<[string], { thread_id: string; tenure: string }>("SELECT thread_id, tenure FROM lead_tenure WHERE task_id = ?").get(taskId);
  return row && { threadId: row.thread_id, tenure: row.tenure };
}

export const provenanceByTarget = (db: Database, targetId: string): Provenance | undefined => {
  const row = db.prepare<[string], ProvenanceRow>("SELECT * FROM card_provenance WHERE target_id = ?").get(targetId);
  return row && provenanceOf(row);
};

export interface CreateRequest { fingerprint: string; targetId: string; provenanceId: string }
export const requestOf = (db: Database, creator: string, sourceId: string, requestId: string): CreateRequest | undefined => {
  const row = db.prepare<[string, string, string], { fingerprint: string; target_id: string; provenance_id: string }>("SELECT fingerprint, target_id, provenance_id FROM card_create_requests WHERE creator_thread_id = ? AND source_id = ? AND request_id = ?").get(creator, sourceId, requestId);
  return row && { fingerprint: row.fingerprint, targetId: row.target_id, provenanceId: row.provenance_id };
};

export const requestFingerprint = (sourceId: string, title: string, description: string, dodItems?: string[]) => createHash("sha256").update(JSON.stringify(dodItems === undefined ? [sourceId, title, description] : [sourceId, title, description, dodItems])).digest("hex");

export interface Edge { provenance: Provenance; source: Task; target: Task }

/**
 * The usable authority of a recorded edge, read from local rows only: the edge is not voided, both endpoints exist and sit in the tracker the edge
 * was written for. A stale edge (a card moved out and back) was voided by the move, so it never passes here. `open` also needs neither card closed or archived.
 */
export function usableEdge(db: Database, tasks: TasksStore, target: Task, options: { open: "both" | "target" | "none" }): Edge {
  const provenance = provenanceByTarget(db, target.id);
  if (!provenance) throw new Refusal(`${target.key} has no creation record from a source card, so nothing here applies to it`);
  if (provenance.voidedAt) throw new Refusal(`The creation record of ${target.key} is void (a card moved to another tracker or was restored by an import)`);
  const source = tasks.getTask(provenance.sourceId);
  const current = tasks.getTask(target.id);
  if (!source || !current || source.projectId !== provenance.projectId || current.projectId !== provenance.projectId)
    throw new Refusal(`${target.key} and its source card are no longer in the tracker the creation record was written for`);
  const open = (card: Task) => {
    const project = tasks.getProject(card.projectId);
    return !card.archivedAt && !!project && !isClosedStatus(project, card.status);
  };
  if (options.open !== "none" && !open(current)) throw new Refusal(`${current.key} must be open and not archived`);
  if (options.open === "both" && !open(source)) throw new Refusal(`The source card ${source.key} must be open and not archived`);
  return { provenance, source, target: current };
}

/**
 * The local same-tracker relationship and the current endpoint facts, for the split-occupancy logic that active-card limit grouping will add. It is display and counting
 * data only: it grants no role, and it is separate from claim eligibility. Null when the card has no recorded edge or the edge is void.
 */
export function splitRelationFacts(db: Database, tasks: TasksStore, targetId: string): { relationshipId: string; sourceId: string; targetId: string; trackerId: string; sourceLead: string | null; targetLead: string | null } | null {
  const provenance = provenanceByTarget(db, targetId);
  const source = provenance && tasks.getTask(provenance.sourceId);
  const target = tasks.getTask(targetId);
  if (!provenance || provenance.voidedAt || !source || !target || source.projectId !== provenance.projectId || target.projectId !== provenance.projectId) return null;
  return { relationshipId: provenance.id, sourceId: source.id, targetId, trackerId: provenance.projectId, sourceLead: leadTenure(db, source.id)?.threadId ?? null, targetLead: leadTenure(db, targetId)?.threadId ?? null };
}
