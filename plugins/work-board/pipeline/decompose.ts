/** The planner's other outcome: the card becomes 2 to 4 subcards with dependencies, in one transaction. */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { TasksApiStore } from "../api";
import { publishCommentsChanged, publishProjectsChanged, publishTasksChanged } from "../api";
import { createDependencyStore } from "../dependencies/store";
import { readDod } from "../dod/store";
import { hasCurrentLead } from "../queue/auto-eligibility";
import { leaveQueue, rowOf, START_QUEUE } from "../queue/store";
import { BACKLOG_STATUS, resolveRoles } from "../shared/status-roles";
import { DEFAULT_TASK_STATUSES } from "../shared/statuses";
import { removeTriage } from "../triage/store";
import { openQuestion, pipelineRun, stepStarts } from "./state";

const subcard = z.strictObject({
  title: z.string().trim().min(1),
  description: z.string().default(""),
  dod: z.array(z.string()).default([]),
  dependsOn: z.array(z.number().int().min(0)).default([]),
});
const subcards = z.array(subcard).min(2, "split a card into at least 2 subcards").max(4, "split a card into at most 4 subcards");

/** Whether the indexes name other subcards and never come back to where they started. */
function assertAcyclic(cards: z.infer<typeof subcards>): void {
  const done = new Set<number>(), open = new Set<number>();
  const visit = (index: number) => {
    if (done.has(index)) return;
    if (open.has(index)) throw new Error("the subcards' dependsOn has a cycle");
    open.add(index);
    for (const next of cards[index]!.dependsOn) {
      if (next >= cards.length || next === index) throw new Error(`subcard ${index}: dependsOn names indexes of other subcards, 0 to ${cards.length - 1}`);
      visit(next);
    }
    open.delete(index);
    done.add(index);
  };
  cards.forEach((_, index) => visit(index));
}

/** Refusals throw and change nothing; returns the new keys. */
export function decomposeCard(bb: BbPluginApi, store: TasksApiStore, input: { taskId: string; cards: unknown; callerThread: string | null }): string[] {
  const db = bb.storage.database();
  const parsed = subcards.safeParse(input.cards);
  if (!parsed.success) throw new Error(`Invalid subcards: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "value"}: ${issue.message}`).join("; ")}`);
  const cards = parsed.data;
  assertAcyclic(cards);
  const dependencies = createDependencyStore(db, store.tasks);
  const touched = new Set<string>([input.taskId]);
  const { projectId, keys } = store.transaction(() => {
    const task = store.tasks.getTask(input.taskId)!;
    const project = store.tasks.getProject(task.projectId)!;
    const run = pipelineRun(db, task.id);
    const planner = run && stepStarts(db, task.id).some((row) => row.step === "planner" && row.createdAt >= run.at && row.threadId === input.callerThread);
    if (!run || !input.callerThread || !planner || rowOf(db, task.id)?.thread_id !== START_QUEUE || hasCurrentLead(db, task.id))
      throw new Error(`only the planner session of ${task.key}'s current planning run may split it`);
    if (run.outcome !== null || openQuestion(db, task.id)) throw new Error(`${task.key} waits for an answer or its planning ended; it cannot be split now`);
    const instead = `ask the owner instead: bb work-board question add ${task.key} --kind decision`;
    if (task.parentTaskId || store.tasks.listSubtasks(task.id).length) throw new Error(`${task.key} has a parent or subtasks and cannot be split; ${instead}`);
    const canceled = resolveRoles(project).canceled;
    if (task.epicId && !canceled) throw new Error(`${task.key} is in an epic and the project has no canceled status; ${instead}`);
    const { blockedBy, blocks } = dependencies.list(task.id);

    leaveQueue(db, task.id, { cause: "decomposed", actor: "Work Board" });
    removeTriage(db, task.id);
    db.prepare<[string]>("UPDATE plan_iteration_holds SET retired=1 WHERE task_id=?").run(task.id);
    if (!task.epicId) {
      const dod = readDod(db, task.id);
      const checklist = dod?.items.length ? `${task.description ? `${task.description}\n\n` : ""}## Definition of done\n${dod.items.map((item) => `- ${item.text}`).join("\n")}` : task.description;
      db.prepare<[string]>("DELETE FROM task_dod WHERE task_id=?").run(task.id);
      store.tasks.updateTask(task.id, { type: "epic", description: checklist });
    }
    const listed = (project.statuses?.length ? project.statuses : DEFAULT_TASK_STATUSES).some((status) => status.id === BACKLOG_STATUS);
    const created = cards.map((card) => store.tasks.createTask({
      projectId: project.id, title: card.title, description: card.description, priority: task.priority, epicId: task.epicId ?? task.id,
      status: listed ? BACKLOG_STATUS : resolveRoles(project).newCard, dodItems: card.dod, dodCreatorThreadId: input.callerThread!,
    }));
    for (const [index, card] of cards.entries()) {
      for (const dependency of new Set(card.dependsOn)) dependencies.add(created[index]!.id, created[dependency]!.id);
      for (const blocker of blockedBy) dependencies.add(created[index]!.id, blocker.id);
    }
    const names = created.map((card) => card.key);
    if (task.epicId) {
      for (const blocked of blocks) {
        dependencies.remove(blocked.id, task.id);
        for (const card of created) dependencies.add(blocked.id, card.id);
        touched.add(blocked.id);
      }
      store.tasks.updateTask(task.id, {
        description: `${task.description ? `${task.description}\n\n` : ""}Split into ${names.join(", ")}.`,
        status: canceled!, statusLog: { by: "Work Board", cause: "split into subcards" },
      });
    }
    for (const card of created) touched.add(card.id);
    store.tasks.createComment({ taskId: task.id, kind: "system", authorName: "Work Board", body: `Planning: Decomposed into ${names.join(", ")} by @thread:${input.callerThread}${task.epicId ? "; this card is canceled" : "; this card is now their epic"}` });
    return { projectId: project.id, keys: names };
  });
  for (const id of touched) {
    publishTasksChanged(bb, id, projectId);
    publishCommentsChanged(bb, id);
  }
  publishProjectsChanged(bb, projectId);
  return keys;
}
