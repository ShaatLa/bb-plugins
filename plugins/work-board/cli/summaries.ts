import { PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import type { registerHandlers, TasksApiStore } from "../api";
import { staleRows } from "../attention/observe";
import { TasksPageCursorError } from "../db";
import { createDependencyStore } from "../dependencies/store";
import { storedPauses } from "../pause/store";
import { planExemptionActive } from "../plan-exemption/record";
import { createPlanStore } from "../plans/store";
import { managerOf } from "../queue/store";
import { isActiveRole, sessionRoleCatalog } from "../session-roles/catalog";
import { planningOn, planningRequired } from "../shared/project-settings";
import { activeTriage, triageLine } from "../triage/store";
import { isClosed, resolveRoles } from "../shared/status-roles";
import { detail, oneLine } from "./format";

const SAMPLE = 10;
type Domain = Pick<ReturnType<typeof registerHandlers>, "questionCounts">;
type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Tasks = TasksApiStore["tasks"];
type Card = NonNullable<ReturnType<Tasks["getTask"]>>;

function storedRole(db: Database, tasks: Tasks, taskId: string, projectId: string, caller?: string | null) {
  if (!caller) return { state: "unknown", role: null, inCatalog: null, manager: null };
  const manager = managerOf(db, projectId) === caller;
  const link = tasks.listTaskThreads(taskId).find(t => t.threadId === caller);
  const former = link ? link.historicalLead : tasks.listRetiredLeads(taskId).some(t => t.threadId === caller);
  const role = former ? "lead" : link?.role ?? null;
  // Removing a key changes future assignments. It does not erase the stored link.
  const inCatalog = role ? isActiveRole(sessionRoleCatalog(db, projectId), role) : null;
  const state = former ? "former_lead" : !link ? "unattached" : role ? "assigned" : "unassigned";
  return { state, role, inCatalog, manager };
}

// Use stored observations only. The interactive card view can reconcile thread
// links, populate role guidance caches and discover PRs while assembling a view.
export function createSummaries(db: Database, tasks: Tasks, domain: Domain) {
  const dependencies = createDependencyStore(db, tasks);
  const plans = createPlanStore(db, tasks);

  // One builder for `preflight` and its combined form: the link set is read once and both answer from it.
  // It takes the card the caller resolved and reads it no further: its row carries the description and the progress note.
  async function summarize(task: Card, caller: string | null | undefined, combined: boolean) {
    const project = tasks.getProject(task.projectId);
    if (!project) throw new Error("Task or project unavailable. Recheck the task key.");
    const { id: taskId, key, status } = task;
    const session = storedRole(db, tasks, taskId, project.id, caller);
    const done = resolveRoles(project).done;
    const links = dependencies.links(taskId);
    const { blockedBy } = links;
    const unmet = blockedBy.filter(t => t.status !== done);
    const sample = [...unmet, ...blockedBy.filter(t => t.status === done)].slice(0, SAMPLE)
      .map(t => ({ key: t.key, status: t.status, satisfied: t.status === done }));
    const head = planningOn(project) ? plans.head(taskId) : null;
    const exempt = planExemptionActive(db, task, project);
    const triage = activeTriage(db, taskId);
    const needsPlan = task.type !== "epic" && planningRequired(project) && !exempt && head?.state !== "approved";
    const pauses = storedPauses(db, taskId);
    const { counts } = await domain.questionCounts({ taskIds: [taskId] });
    const owner = counts.find(c => c.taskId === taskId);
    const unknown: string[] = [];
    if (!owner) unknown.push("owner");
    if (session.state === "unknown") unknown.push("caller");
    if (!done && blockedBy.length) unknown.push("done_status");
    const reasons: string[] = [];
    if (task.archivedAt) reasons.push("archived");
    if (isClosed(project, status)) reasons.push("closed");
    if (unmet.length) reasons.push("dependencies");
    if (pauses.length) reasons.push("paused");
    if (owner?.waitingOnOwner) reasons.push("owner");
    if (needsPlan) reasons.push("plan");
    const drilldown = `bb work-board dependency list ${key} --json`;
    // The combined answer already holds the links and the role, so it never sends the reader back for them.
    const read = combined
      ? `Read project role guidance with bb work-board show ${key} --brief --role-guidance, or the description with show ${key} --brief`
      : `Verify your role with bb work-board preflight ${key}; use show ${key} --brief --role-guidance for project guidance or show ${key} --brief for the description`;
    const next = task.archivedAt || isClosed(project, status) ? "No start for an archived or closed card."
      : unknown.length ? "Verify missing information before proceeding."
      : unmet.length ? combined ? "Wait for the waiting predecessors and report them as blockers." : `Wait for predecessors. Check with ${drilldown}`
      : pauses.length || owner?.waitingOnOwner ? `Review waits with bb work-board show ${key} --brief`
      : needsPlan ? `Check planning requirements with bb work-board plan show ${key}`
      : read;
    const summary = {
      key, status, session,
      ...(triage ? { triage: triageLine(triage, exempt) } : {}),
      planning: { mode: project.planning ?? "off", state: head?.state ?? null, version: head?.version ?? null, exempt },
      predecessors: { done, total: blockedBy.length, unmet: unmet.length, sample, drilldown },
      pauses: [...new Set(pauses.map(p => p.signal))].slice(0, SAMPLE),
      waitingOnOwner: owner?.waitingOnOwner ?? null, reasons, unknown, next,
    };
    return { summary, links };
  }

  async function preflight(task: Card, caller?: string | null) {
    return (await summarize(task, caller, false)).summary;
  }

  /** `work_board_context`: the full `dependency list` result and the preflight summary computed from it. */
  async function context(task: Card, caller?: string | null) {
    const { summary: { predecessors: { done, total, unmet }, ...summary }, links } = await summarize(task, caller, true);
    return { ...summary, predecessors: { done, total, unmet }, dependencies: links };
  }

  async function attention(projectId: string, limit: number, cursor?: string) {
    const project = tasks.getProject(projectId);
    if (!project) throw new Error("Project unavailable. Recheck the project prefix.");
    const done = resolveRoles(project).done;
    const nowMs = Date.now();
    let page;
    try {
      page = tasks.listTasksPage({ projectId, archive: "active", sort: "manual", limit, cursor, nowMs });
    } catch (error) {
      if (error instanceof TasksPageCursorError) throw new PluginCliError(error.message, { code: error.code, hint: "Restart without --cursor." });
      throw error;
    }
    const ids = page.tasks.map(t => t.id);
    const blockers = dependencies.blockers(ids);
    const flags = tasks.staleStatusFlags(ids, projectId, nowMs);
    // Stale flags are sparse. A known open PR can mask an unread second PR.
    const evidence = new Map(staleRows(db, ids, projectId, nowMs).map(row => [row.id, row]));
    const owners = new Map((await domain.questionCounts({ taskIds: ids })).counts.map(row => [row.taskId, row]));
    const items = page.tasks.flatMap(({ id, key, status }) => {
      const owner = owners.get(id);
      const observation = evidence.get(id);
      const unknown: string[] = [];
      if (!owner) unknown.push("owner");
      if (!observation) unknown.push("observations");
      else if (observation.unknown_pr) unknown.push("pr_state");
      const stale = flags.get(id) ?? [];
      const unmet = blockers.get(id) ?? [];
      if (!done && unmet.length) unknown.push("done_status");
      if (!unknown.length && !owner?.waitingOnOwner && !stale.length && !unmet.length) return [];
      return [{
        key, status, waitingOnOwner: owner?.waitingOnOwner ?? null,
        stale, unknown, unmet: unmet.length, blockedBy: unmet.slice(0, SAMPLE).map(t => t.key),
      }];
    });
    return { scanned: ids.length, items, nextCursor: page.nextCursor };
  }
  return { preflight, context, attention };
}

type Reads = ReturnType<typeof createSummaries>;

type Preflight = Awaited<ReturnType<Reads["preflight"]>>;
type Context = Awaited<ReturnType<Reads["context"]>>;
type Fields = (readonly [string, unknown])[];

function summaryText(row: Preflight | Context, links: Fields) {
  const { session, planning, predecessors: deps } = row;
  return detail([
    ["Task", `${row.key} (${row.status})`],
    ["Session", [session.role, session.state, session.inCatalog === false && "(not in catalog)", session.manager && "manager"].filter(Boolean).join(" ")],
    ...(row.triage ? [["Triage", row.triage] as const] : []),
    ["Plan", [planning.mode, planning.state && `v${planning.version} ${planning.state}`, planning.exempt && "exempt"].filter(Boolean).join(" ")],
    ["Predecessors", `${deps.unmet}/${deps.total} unmet, Done=${deps.done ?? "unset"}`],
    ...links,
    ["Reasons", [...row.reasons, ...row.pauses].join(", ") || "-"],
    ["Unknown", row.unknown.join(", ") || "-"],
    ["Next", row.next],
  ]);
}

const predecessorLine = (t: { key: string; status: string }, satisfied: boolean) =>
  ["", `${t.key} (${t.status}) ${satisfied ? "satisfied" : "waiting"}`] as const;

export function preflightText(row: Preflight) {
  const deps = row.predecessors;
  return summaryText(row, [
    ...deps.sample.map(t => predecessorLine(t, t.satisfied)),
    ...(deps.total > deps.sample.length ? [["All", deps.drilldown] as const] : []),
  ]);
}

export function contextText(row: Context) {
  const { blockedBy, blocks, related } = row.dependencies;
  const linked = (tasks: typeof blocks) => tasks.map(t => `${t.key} (${t.status})`).join(", ") || "none";
  return summaryText(row, [
    ...blockedBy.map(t => predecessorLine(t, t.status === row.predecessors.done)),
    ["Blocks", linked(blocks)],
    ["Related", linked(related)],
  ]);
}

export function attentionText(page: Awaited<ReturnType<Reads["attention"]>>, prefix: string, limit: number) {
  const lines = page.items.map(t => oneLine([
    t.key, t.status, t.waitingOnOwner && "waiting on owner",
    ...t.stale, ...t.unknown.map(field => `unknown: ${field}`),
    t.unmet && `blocked by ${t.blockedBy.join(", ")}${t.unmet > t.blockedBy.length ? ` (${t.unmet} total)` : ""}`,
  ].filter(Boolean).join("  ")));
  lines.push(`Scanned ${page.scanned}, flagged ${page.items.length} on this page.`);
  if (page.nextCursor) lines.push(`Continue: bb work-board attention --project ${prefix} --limit ${limit} --cursor ${page.nextCursor}`);
  return lines.join("\n");
}
