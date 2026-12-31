import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { publishCommentsChanged, publishTasksChanged, type TasksApiStore } from "../api";
import { readFactsIfLimited, admitRole } from "../active-limit/admission";
import type { Task } from "../db";
import { createUlid } from "../db/store";
import { MANUAL_PRESET_NAME } from "../delegate/attach";
import { publishThreadsChanged, taskThreadLiveStatus } from "../delegate";
import { threadUnavailable, recordThreadLink } from "../lifecycle/thread-links";
import { errorMessage } from "../shared/errors";
import { truncateToWidth } from "../shared/text-measure";
import { isClosedStatus } from "../shared/workflow-policy";
import { isActiveRole, LEAD_ROLE, roleKeySchema, sessionRoleCatalog } from "../session-roles/catalog";
import { applyRoleOnAttach } from "../session-roles/service";
import { leadTenure, provenanceByTarget, Refusal, requestFingerprint, requestOf, usableEdge, type Edge } from "./store";

export const CREATE_FROM_SOURCE_TOOL = "work_board_create_card_from_source";
export const CLAIM_CREATED_CARD_LEAD_TOOL = "work_board_claim_created_card_lead";
export const ATTACH_CREATED_CARD_CHILD_TOOL = "work_board_attach_created_card_child";

const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
const keyField = z.string().min(1).describe("Card key, e.g. EXA-12");
export const createParameters = z.strictObject({
  sourceKey: keyField.describe("Key of the open card you lead and split the new card off from"),
  title: z.string().trim().min(1).max(300).describe("Title of the new card"),
  description: z.string().max(20000).optional().describe("Description of the new card"),
  dodItems: z.array(z.string()).optional().describe("Initial Definition of done items"),
  requestId: z.string().regex(/^[A-Za-z0-9._:-]{8,64}$/).describe("Your own retry key, 8-64 characters of letters, digits and . _ : -; the same id with the same text returns the same card"),
});
export const claimParameters = z.strictObject({ key: keyField.describe("Key of the card you created with work_board_create_card_from_source") });
export const attachParameters = z.strictObject({
  key: keyField.describe("Key of a card whose current lead you are, created from a source card"),
  threadId: z.string().startsWith("thr_").describe("Your own child session; it names the child only, never the caller"),
  role: roleKeySchema.describe("An active project role other than lead"),
});

export function registerCreatedCardTools(bb: BbPluginApi, store: TasksApiStore): void {
  const db = bb.storage.database();
  const tasks = store.tasks;
  const resolve = (key: string) => tasks.getTaskByKey(key) ?? tasks.getTask(key);
  const host = async (threadId: string) => { try { return await bb.sdk.threads.get({ threadId }); } catch { return null; } };
  const callerOf = (ctx: { threadId?: unknown } | undefined) => (typeof ctx?.threadId === "string" && ctx.threadId.startsWith("thr_") ? ctx.threadId : null);
  /** The identities, trackers and statuses an authority decision rests on; compared before and inside a write, so an unrelated edit to a card does not count as a change. */
  const edgeKey = (edge: Edge) => [edge.provenance, ...[edge.source, edge.target].map((card) => [card.id, card.projectId, card.status, card.archivedAt])];
  const published = (task: Task, comments: boolean) => {
    if (comments) publishCommentsChanged(bb, task.id);
    publishThreadsChanged(bb, task.id);
    publishTasksChanged(bb, task.id, task.projectId);
  };

  /** The caller as the available current lead of `card`: the exact active slot and its tenure, read from Work Board's rows. */
  const currentLead = (card: Task, caller: string, what: string) => {
    const lead = leadTenure(db, card.id);
    const link = tasks.getTaskThreadByThreadId(card.id, caller);
    if (!lead || lead.threadId !== caller || !link || link.role !== LEAD_ROLE || link.historicalLead)
      throw new Refusal(`Only the current lead of ${what} can do this`);
    return { lead, link };
  };

  bb.agents.registerTool({
    name: CREATE_FROM_SOURCE_TOOL,
    description: "As the current lead of an open source card, create a new card in the same tracker and record that you created it from the source. This is the only way to create the record that lets you later take the new card's lead role (work_board_claim_created_card_lead) and attach your own children to it. It assigns no role. Inputs: sourceKey, title, optional description and dodItems, requestId (your retry key). Without this tool, ask the owner to assign roles in the card's role picker.",
    parameters: createParameters,
    async execute(input, ctx) {
      const caller = callerOf(ctx);
      if (!caller) return refuse("No calling thread context; nothing was created");
      const parsed = createParameters.safeParse(input);
      if (!parsed.success) return refuse("Provide exactly sourceKey, title, optional description and requestId; nothing was created");
      const { sourceKey, title, requestId } = parsed.data;
      const description = parsed.data.description ?? "";
      const source = resolve(sourceKey);
      if (!source) return refuse(`Card ${sourceKey} was not found; nothing was created`);
      const print = requestFingerprint(source.id, title, description, parsed.data.dodItems);
      const replay = (): Task | null => {
        const request = requestOf(db, caller, source.id, requestId);
        if (!request) return null;
        if (request.fingerprint !== print) throw new Refusal("This requestId was already used for a different card; use a new requestId");
        const current = tasks.getTask(source.id);
        if (!current || leadTenure(db, source.id)?.threadId !== caller) throw new Refusal("Only the current lead of the source card can repeat this request");
        const target = tasks.getTask(request.targetId);
        const provenance = provenanceByTarget(db, request.targetId);
        if (!target || !provenance || provenance.id !== request.provenanceId || provenance.voidedAt || target.projectId !== provenance.projectId || current.projectId !== provenance.projectId)
          throw new Refusal("The card created for this requestId was moved or deleted; nothing was created again");
        return target;
      };
      const authority = () => {
        const card = tasks.getTask(source.id);
        const project = card && tasks.getProject(card.projectId);
        if (!card || !project || card.projectId !== source.projectId) throw new Refusal("The source card must stay in its tracker");
        if (card.archivedAt || isClosedStatus(project, card.status)) throw new Refusal("The source card must be open and not archived");
        return { card, ...currentLead(card, caller, "the source card") };
      };
      let result: { task: Task; created: boolean };
      try {
        const early = replay();
        if (early) return `${early.key} was already created from ${source.key} for this requestId; nothing else was done`;
        const before = authority();
        const thread = await host(caller);
        if (!thread || threadUnavailable(thread)) return refuse("The host could not confirm the caller is available; nothing was created");
        result = store.transaction(() => {
          const again = replay();
          if (again) return { task: again, created: false };
          const now = authority();
          if (now.link.id !== before.link.id || now.lead.tenure !== before.lead.tenure || now.card.projectId !== before.card.projectId)
            throw new Error("The lead of the source card changed while checking availability; try again");
          const task = tasks.createTask({ projectId: now.card.projectId, origin: { kind: "card", card: now.card.id }, title, description, dodItems: parsed.data.dodItems, dodCreatorThreadId: caller, priority: "none", dueDate: null });
          const id = createUlid();
          const at = new Date().toISOString();
          db.prepare<[string, string, string, string, string, string, string]>("INSERT INTO card_provenance(id, source_id, target_id, project_id, creator_thread_id, source_tenure, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
            .run(id, now.card.id, task.id, now.card.projectId, caller, now.lead.tenure, at);
          db.prepare<[string, string, string, string, string, string, string]>("INSERT INTO card_create_requests(creator_thread_id, source_id, request_id, fingerprint, target_id, provenance_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
            .run(caller, now.card.id, requestId, print, task.id, id, at);
          tasks.createComment({ taskId: task.id, threadId: caller, kind: "system", authorName: "Work Board", body: `Created from ${now.card.key} by @thread:${caller}, the lead of ${now.card.key} (relationship ${id}); no role was assigned` });
          return { task, created: true };
        });
      } catch (error) {
        return refuse(`${errorMessage(error)}; nothing was created`);
      }
      if (!result.created) return `${result.task.key} was already created from ${source.key} for this requestId; nothing else was done`;
      published(result.task, true);
      return `Created ${result.task.key} from ${source.key}. To lead it, call ${CLAIM_CREATED_CARD_LEAD_TOOL} with key ${result.task.key} while ${source.key} is open and you still lead it; then attach your children with ${ATTACH_CREATED_CARD_CHILD_TOOL}`;
    },
  });

  /** Everything the claim depends on, read from Work Board's rows only; read again inside the write and compared. */
  const readClaim = (key: string, caller: string) => {
    const found = resolve(key);
    if (!found) throw new Refusal(`Card ${key} was not found`);
    const edge = usableEdge(db, tasks, found, { open: "none" });
    const { provenance, source, target } = edge;
    if (provenance.creatorThreadId !== caller) throw new Refusal(`Only the session that created ${target.key} from ${source.key} can claim its lead role`);
    const targetLead = leadTenure(db, target.id);
    const link = tasks.getTaskThreadByThreadId(target.id, caller);
    // A repeat of the claim that is still in force changes nothing, whatever happened to the source since.
    if (targetLead && provenance.claimThreadId === caller && provenance.claimTenure === targetLead.tenure && targetLead.threadId === caller)
      return { edge, link, targetLead, again: true as const };
    usableEdge(db, tasks, found, { open: "both" });
    const sourceLead = leadTenure(db, source.id);
    if (!sourceLead || sourceLead.threadId !== caller || sourceLead.tenure !== provenance.sourceTenure)
      throw new Refusal(`You no longer hold the lead role on ${source.key} that you held when you created ${target.key}; the creation record cannot be used`);
    if (targetLead) throw new Refusal(`${target.key} already has a current lead; this tool never replaces one. Ask the lead, the manager or the owner for a handover`);
    if (provenance.targetLeadUsedAt) throw new Refusal(`The lead slot of ${target.key} was already used, so the creation record no longer grants it. Ask the owner or the manager`);
    if (link?.historicalLead) throw new Refusal(`You are a former lead of ${target.key}; the role correction path brings a former lead back, not this tool`);
    if (link?.role) throw new Refusal(`You already hold the role ${link.role} on ${target.key}; correct it through the usual path`);
    return { edge, link, targetLead, again: false as const, sourceLead };
  };

  bb.agents.registerTool({
    name: CLAIM_CREATED_CARD_LEAD_TOOL,
    description: "Take the lead role on a card you created from your own card with work_board_create_card_from_source, while you still lead the source card and the new card has never had a lead. Inputs: key. It refuses an occupied slot, a card that already had a lead, and a source you no longer lead. Without this tool, the owner assigns the lead in the card's role picker.",
    parameters: claimParameters,
    async execute(input, ctx) {
      const caller = callerOf(ctx);
      if (!caller) return refuse("No calling thread context; nothing was changed");
      const parsed = claimParameters.safeParse(input);
      if (!parsed.success) return refuse("Provide exactly key; nothing was changed");
      const { key } = parsed.data;
      let outcome: { target: Task; changed: boolean };
      try {
        const before = readClaim(key, caller);
        if (before.again) return `You already lead ${before.edge.target.key} through this claim; nothing was changed`;
        const thread = await host(caller);
        if (!thread || threadUnavailable(thread)) return refuse("The host could not confirm the caller is available; nothing was changed");
        const facts = await readFactsIfLimited(bb, store, before.edge.target.projectId);
        const snapshot = (value: ReturnType<typeof readClaim>) => JSON.stringify([edgeKey(value.edge), value.link && [value.link.id, value.link.role, value.link.historicalLead], value.targetLead, "sourceLead" in value ? value.sourceLead : null]);
        outcome = store.transaction(() => {
          const now = readClaim(key, caller);
          if (snapshot(now) !== snapshot(before)) throw new Error("The cards, roles or attachments changed while checking availability; try again");
          if (now.again) return { target: now.edge.target, changed: false };
          const { provenance, source, target } = now.edge;
          // Active-card limit admission first: a refusal leaves no attachment, role or provenance use.
          admitRole(db, { taskId: target.id, role: LEAD_ROLE, path: "created-card claim", actor: caller, host: facts });
          if (!now.link) {
            tasks.upsertTaskThread({ taskId: target.id, threadId: caller, presetName: MANUAL_PRESET_NAME, title: truncateToWidth(thread.title ?? thread.titleFallback ?? target.key, 120), liveStatus: taskThreadLiveStatus(thread), linkOrigin: "manual" });
            recordThreadLink(tasks, target.id, caller, `Thread attached: @thread:${caller}`);
          }
          applyRoleOnAttach(db, target, caller, LEAD_ROLE, { store: tasks, path: "created-card claim", actor: caller, admitted: true });
          const tenure = leadTenure(db, target.id)!;
          db.prepare<[string, string, string, string]>("UPDATE card_provenance SET claim_thread_id = ?, claim_tenure = ?, claimed_at = ? WHERE id = ?").run(caller, tenure.tenure, new Date().toISOString(), provenance.id);
          tasks.createComment({ taskId: target.id, threadId: caller, kind: "system", authorName: "Work Board", body: `Session role on ${target.key}: @thread:${caller} changed from ${now.link?.role ?? "none"} to lead (by ${caller}, created-card claim; source ${source.key}, relationship ${provenance.id})` });
          return { target, changed: true };
        });
      } catch (error) {
        return refuse(`${errorMessage(error)}; nothing was changed`);
      }
      if (!outcome.changed) return `You already lead ${outcome.target.key} through this claim; nothing was changed`;
      published(outcome.target, true);
      return `You now lead ${outcome.target.key}. Attach your own children with ${ATTACH_CREATED_CARD_CHILD_TOOL}`;
    },
  });

  const readAttach = (key: string, caller: string, threadId: string, role: string) => {
    const found = resolve(key);
    if (!found) throw new Refusal(`Card ${key} was not found`);
    const edge = usableEdge(db, tasks, found, { open: "target" });
    const { target } = edge;
    const { lead } = currentLead(target, caller, target.key);
    if (threadId === caller) throw new Refusal("threadId names a child session, not yourself");
    const catalog = sessionRoleCatalog(db, target.projectId);
    if (role === LEAD_ROLE) throw new Refusal("The lead role is handed over through the usual path, not attached here");
    if (!isActiveRole(catalog, role)) throw new Refusal(`Role ${role} is not one of the project's session roles; read them with config get sessionRoles`);
    const link = tasks.getTaskThreadByThreadId(target.id, threadId);
    if (link?.historicalLead) throw new Refusal(`${threadId} is a former lead of ${target.key}; use the usual correction path`);
    if (link && link.role !== null && link.role !== role) throw new Refusal(`${threadId} already holds the role ${link.role} on ${target.key}; correct it through the usual path`);
    // The bb project this tracker is linked to now: the child's host project is judged against it, and a relink between the read and the write is a change.
    const linked = tasks.getProject(target.projectId)?.linkedBbProjectId ?? null;
    if (!linked) throw new Refusal("This tracker is not linked to a bb project, so the host cannot confirm the child belongs to it");
    return { edge, lead, link, linked, same: link?.role === role };
  };

  bb.agents.registerTool({
    name: ATTACH_CREATED_CARD_CHILD_TOOL,
    description: "As the current lead of a card created from a source card, attach your own child session with a project role other than lead. The host must confirm the child is available, is your direct child and belongs to the tracker's bb project. Inputs: key, threadId (the child), role. Without this tool, the owner assigns roles in the card's role picker.",
    parameters: attachParameters,
    async execute(input, ctx) {
      const caller = callerOf(ctx);
      if (!caller) return refuse("No calling thread context; nothing was changed");
      const parsed = attachParameters.safeParse(input);
      if (!parsed.success) return refuse("Provide exactly key, threadId and role; nothing was changed");
      const { key, threadId, role } = parsed.data;
      let outcome: { target: Task; changed: boolean };
      try {
        const before = readAttach(key, caller, threadId, role);
        const { target } = before.edge;
        const [callerThread, child] = await Promise.all([host(caller), host(threadId)]);
        if (!callerThread || threadUnavailable(callerThread)) return refuse("The host could not confirm the caller is available; nothing was changed");
        if (!child || threadUnavailable(child) || child.status === "stopping") return refuse("The host could not confirm the child session is available; nothing was changed");
        if (child.parentThreadId !== caller) return refuse("The child must be your own direct child session; nothing was changed");
        if (child.projectId !== before.linked) return refuse("The child is not in the bb project this tracker is linked to; nothing was changed");
        const facts = await readFactsIfLimited(bb, store, target.projectId);
        const snapshot = (value: ReturnType<typeof readAttach>) => JSON.stringify([edgeKey(value.edge), value.lead, value.linked, value.link && [value.link.id, value.link.role, value.link.historicalLead]]);
        outcome = store.transaction(() => {
          const now = readAttach(key, caller, threadId, role);
          if (snapshot(now) !== snapshot(before)) throw new Error("The cards, roles, attachments or the tracker's bb project changed while checking availability; try again");
          if (child.projectId !== now.linked) throw new Error("The child is not in the bb project this tracker is linked to");
          if (now.same) return { target, changed: false };
          const { provenance, source } = now.edge;
          admitRole(db, { taskId: target.id, role, path: "created-card attach", actor: caller, host: facts });
          if (!now.link) {
            tasks.upsertTaskThread({ taskId: target.id, threadId, presetName: MANUAL_PRESET_NAME, title: truncateToWidth(child.title ?? child.titleFallback ?? target.key, 120), liveStatus: taskThreadLiveStatus(child), linkOrigin: "manual" });
            recordThreadLink(tasks, target.id, threadId, `Thread attached: @thread:${threadId}`);
          }
          applyRoleOnAttach(db, target, threadId, role, { store: tasks, path: "created-card attach", actor: caller, admitted: true });
          tasks.createComment({ taskId: target.id, threadId: caller, kind: "system", authorName: "Work Board", body: `Session role on ${target.key}: @thread:${threadId} changed from ${now.link?.role ?? "none"} to ${role} (by ${caller}, created-card attach; source ${source.key}, relationship ${provenance.id})` });
          return { target, changed: true };
        });
      } catch (error) {
        return refuse(`${errorMessage(error)}; nothing was changed`);
      }
      if (!outcome.changed) return `${threadId} already has role ${role} on ${outcome.target.key}; nothing was changed`;
      published(outcome.target, true);
      return `${threadId} now has role ${role} on ${outcome.target.key}`;
    },
  });
}
