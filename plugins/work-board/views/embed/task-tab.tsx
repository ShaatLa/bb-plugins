import { experimental_useAppPanel, type ExperimentalPanelController } from "@get-bb/plugin-sdk/app";
import { openThreadTab } from "../../components/thread-panel-controller.js";
import { DialogScope } from "@/components/ui/dialog";
import { TasksRefreshProvider } from "../../shell/refresh.js";
import { TaskStatusesProvider } from "../../shell/task-statuses.js";
import { DetailView } from "../detail/index.js";
import { ThreadPlanScope } from "../plan/open.js";
import { TASK_KEY_PATTERN } from "./index.js";

export const TASK_DETAIL_TAB = { id: "task-detail", context: { kind: "thread" }, availability: "action" } as const;
export function openTaskTab(panel: Pick<ExperimentalPanelController, "openTab">, key: string, threadId?: string): boolean {
  if (!TASK_KEY_PATTERN.test(key)) return false;
  const taskKey = key.toUpperCase();
  const target = { tab: TASK_DETAIL_TAB, params: { taskKey }, title: taskKey };
  return panel.openTab(target) || (!!threadId && openThreadTab(threadId, target));
}

export function TaskDetailTab({ threadId, params }: { threadId: string; params: unknown }) {
  const panel = experimental_useAppPanel();
  const taskKey = typeof params === "object" && params !== null && "taskKey" in params && typeof params.taskKey === "string" && TASK_KEY_PATTERN.test(params.taskKey) ? params.taskKey : null;
  if (!taskKey) return <p role="status">No task selected.</p>;
  return <ThreadPlanScope.Provider value={threadId}><DialogScope className="relative h-full min-h-0"><TasksRefreshProvider><TaskStatusesProvider>
    <div className="h-full overflow-y-auto"><DetailView taskKey={taskKey} surfaceMode="owner" onBack={() => panel.close()} backLabel="Close task" /></div>
  </TaskStatusesProvider></TasksRefreshProvider></DialogScope></ThreadPlanScope.Provider>;
}
