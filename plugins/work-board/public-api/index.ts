import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksStore } from "../db";
import { publicRpcContract, type ProjectManagerAnswer, type ProjectManagerReason } from "../shared/public";
import { configuredManager } from "../attention/modes";
import { decisionContext } from "../decision/context";
import { deliveryHistory } from "../delivery";
import { listReportTypes } from "../config/report-notifications";
import { DEFAULT_TASK_STATUSES, type TaskStatusDefinition, STATUS_ICON_NAME_PREFIX, statusCssColor, statusGlyph } from "../shared/statuses";

const taskUrl = (key: string) => `/plugins/work-board/work-board/task/${key}`;

function publicStatus(statuses: readonly TaskStatusDefinition[], id: string) {
  const def: TaskStatusDefinition = statuses.find((s) => s.id === id) ?? { id, name: id };
  return { ...def, iconName: STATUS_ICON_NAME_PREFIX + statusGlyph(id, def.icon), cssColor: statusCssColor(id, def.color) };
}

export const THREAD_BOARD_COLUMN_CARDS = 30;

const trackerRef = ({ id, name }: { id: string; name: string }) => ({ id, name, url: `/plugins/work-board/work-board/${id}?view=board` });

/** The board of the project linked to the thread's bb project, as the thread side panel tab shows it. */
export function threadBoard(store: TasksStore, threadId: string, bbProjectId: string | null) {
  const links = store.listTaskThreadsByThreadId(threadId);
  const mine = new Set(links.map((link) => link.taskId));
  const linked = store.listProjects().filter((project) => bbProjectId !== null && project.linkedBbProjectId === bbProjectId);
  // Several boards can share one bb project: prefer the one holding this thread's tasks.
  const project = linked.find((candidate) => links.some((link) => store.getTask(link.taskId)?.projectId === candidate.id)) ?? linked[0];
  if (!project) return { project: null, columns: [] };
  const statuses = project.statuses ?? DEFAULT_TASK_STATUSES;
  const tasks = store.listTasks({ projectId: project.id, archive: "active" })
    .filter((task) => task.parentTaskId === null)
    .sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const columns = statuses.map((def) => {
    const all = tasks.filter((task) => task.status === def.id);
    // Cards past the cap are dropped, except this thread's own.
    const cards = all.filter((task, index) => index < THREAD_BOARD_COLUMN_CARDS || mine.has(task.id));
    return {
      status: publicStatus(statuses, def.id),
      total: all.length,
      cards: cards.map((task) => ({ key: task.key, title: task.title, type: task.type, priority: task.priority, mine: mine.has(task.id), url: taskUrl(task.key) })),
    };
  });
  return { project: trackerRef(project), columns };
}

/** Why the configured session cannot be named as the manager, from one host read; null when it can. */
async function managerSessionProblem(bb: BbPluginApi, threadId: string, bbProjectId: string): Promise<ProjectManagerReason | null> {
  try {
    const thread = await bb.sdk.threads.get({ threadId });
    if (!thread || thread.id !== threadId) return "manager_unverified";
    if (thread.deletedAt != null) return "manager_deleted";
    if (thread.archivedAt != null) return "manager_archived";
    return thread.projectId === bbProjectId ? null : "manager_other_project";
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found" ? "manager_deleted" : "manager_unverified";
  }
}

/**
 * The manager of the tracker linked to a bb project. A pure read: it does not go through the attention service's lookup, which
 * records deletion evidence that a later manager claim relies on.
 */
export async function projectManager(bb: BbPluginApi, store: TasksStore, bbProjectId: string): Promise<ProjectManagerAnswer> {
  const db = bb.storage.database();
  const current = () => {
    const linked = store.listProjects().filter((project) => project.linkedBbProjectId === bbProjectId);
    const tracker = linked.length === 1 ? linked[0]! : null;
    return { linked: linked.length, tracker, manager: tracker && configuredManager(db, tracker.id) };
  };
  const before = current();
  if (!before.tracker) return { status: "unavailable", reason: before.linked ? "tracker_ambiguous" : "tracker_not_linked", tracker: null };
  const tracker = trackerRef(before.tracker);
  if (!before.manager) return { status: "unavailable", reason: "manager_not_set", tracker };
  const problem = await managerSessionProblem(bb, before.manager, bbProjectId);
  // The link or the setting may have moved during the read, which then says nothing about the current manager.
  const after = current();
  const reason = after.tracker?.id !== tracker.id || after.manager !== before.manager ? "manager_unverified" : problem;
  return reason ? { status: "unavailable", reason, tracker } : { status: "assigned", tracker, manager: { threadId: before.manager } };
}

/** Tasks currently linked to a thread, newest link first. */
export function threadTasks(store: TasksStore, threadId: string) {
  const tasks = store
    .listTaskThreadsByThreadId(threadId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .flatMap((link) => {
      const task = store.getTask(link.taskId);
      const project = task && store.getProject(task.projectId);
      if (!task || !project) return [];
      const status = publicStatus(project.statuses ?? DEFAULT_TASK_STATUSES, task.status);
      return [{
        key: task.key,
        title: task.title,
        status,
        projectName: project.name,
        archived: task.archivedAt != null,
        linkName: link.presetName,
        linkedAt: link.updatedAt,
        url: taskUrl(task.key),
      }];
    });
  return { tasks };
}

export function registerPublicApi(bb: BbPluginApi, store: TasksStore): void {
  bb.rpc.register(publicRpcContract, {
    listReportTypes: ({projectId}) => {
      if (!store.getProject(projectId)) throw new Error(`Project not found: ${projectId}`);
      return listReportTypes(bb.storage.database(), projectId);
    },
    getDecisionContext: (input) => decisionContext(bb, { tasks: store }, input.taskId),
    "projectManager.v1": (input) => projectManager(bb, store, input.bbProjectId),
    deliveryHistory: (input) => deliveryHistory(bb.storage.database(), store, input),
    threadTasks: (input) => threadTasks(store, input.threadId),
    threadBoard: async (input) => {
      const bbProjectId = await bb.sdk.threads.get({ threadId: input.threadId }).then((thread) => thread.projectId, () => null);
      return threadBoard(store, input.threadId, bbProjectId);
    },
  }, {
    experimental_discoverable: true,
    experimental_description: "Work Board tasks linked to a thread, the board of the thread's project, the manager of a bb project's tracker, and the delivery history of a project's cards: statuses, sessions by role, review verdicts and PRs.",
  });
}
