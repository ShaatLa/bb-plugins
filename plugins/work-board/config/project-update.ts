import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { cardsInStatuses, publishProjectsChanged, publishStatusMoves, type TasksApiStore } from "../api";
import type { Project, UpdateProjectInput } from "../db/types";
import { refreshIterationQuestionCopy } from "../plans/iteration-question-copy";
import { DEFAULT_TASK_STATUSES, STALE_STATUSES, taskStatusesSchema, type TaskStatusDefinition } from "../shared/statuses";
import { dispatchOracle, type OracleSnapshot } from "../structured/oracle";

/**
 * The one writer of a project's fields for the owner's app and for the manager's authorized setting change, with every side effect.
 * `authorize` runs first inside the write transaction, so a refused or failed write consumes nothing; `verify` judges the saved result there.
 */
export function writeProjectUpdate(
  bb: BbPluginApi,
  store: TasksApiStore,
  { projectId, baseStatuses, ...changes }: UpdateProjectInput & { projectId: string; baseStatuses?: TaskStatusDefinition[] | undefined },
  authorize?: () => void,
  verify?: (before: Project | undefined, after: Project) => void,
) {
  const canonical = (statuses: unknown) => JSON.stringify(taskStatusesSchema.parse(statuses));
  const moving = cardsInStatuses(bb, projectId, Object.keys(changes.statusMoves ?? {}));
  const oracleSnapshots: OracleSnapshot[] = [];
  const { before, project, questions } = store.transaction(() => {
    authorize?.();
    const before = store.tasks.getProject(projectId);
    if (baseStatuses && canonical(before?.statuses ?? DEFAULT_TASK_STATUSES) !== canonical(baseStatuses)) throw new Error(STALE_STATUSES);
    const project = store.tasks.updateProject(projectId, changes);
    verify?.(before, project);
    const questions = project.ownerLanguage !== before?.ownerLanguage || project.maxPlanIterations !== before?.maxPlanIterations
      ? refreshIterationQuestionCopy(bb.storage.database(), { projectId }, oracleSnapshots) : [];
    return { before, project, questions };
  });
  oracleSnapshots.forEach(snapshot => dispatchOracle(bb, snapshot));
  if ((project.strictPlanning ?? "off") !== (before?.strictPlanning ?? "off")) bb.log.info(`strict planning for ${project.prefix}: ${before?.strictPlanning ?? "off"} → ${project.strictPlanning}`);
  if ((project.planExemptionPolicy ?? "off") !== (before?.planExemptionPolicy ?? "off")) bb.log.info(`plan exemption policy for ${project.prefix}: ${before?.planExemptionPolicy ?? "off"} → ${project.planExemptionPolicy}`);
  if ((project.requireRecapApproval ?? "off") !== (before?.requireRecapApproval ?? "off")) bb.log.info(`require Overview approval for ${project.prefix}: ${before?.requireRecapApproval ?? "off"} → ${project.requireRecapApproval}`);
  if ((project.planning ?? "off") !== (before?.planning ?? "off")) bb.log.info(`planning for ${project.prefix}: ${before?.planning ?? "off"} → ${project.planning}`);
  publishProjectsChanged(bb, project.id);
  publishStatusMoves(bb, project.id, moving);
  for (const taskId of questions) bb.realtime.publish("tasks:changed", { taskId, projectId });
  return project;
}
