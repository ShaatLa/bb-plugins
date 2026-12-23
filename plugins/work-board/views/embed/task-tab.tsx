import { useMemo } from "react";
import { experimental_useAppPanel, type ExperimentalPanelController } from "@get-bb/plugin-sdk/app";
import { openThreadTab } from "../../components/thread-panel-controller.js";
import { closePageCardTab, openPageCardTab } from "../../components/card-tab.js";
import { DialogScope } from "@/components/ui/dialog";
import { TasksRefreshProvider } from "../../shell/refresh.js";
import { TasksNavigationContext, useTasksNavigation, type TasksNavigation } from "../../shell/routes.js";
import { TaskStatusesProvider } from "../../shell/task-statuses.js";
import { DetailView } from "../detail/index.js";
import { HostedPlanScope, openPlanTab, ThreadPlanScope } from "../plan/open.js";
import { TASK_KEY_PATTERN } from "./index.js";

export const TASK_DETAIL_TAB = { id: "task-detail", context: { kind: "thread" }, availability: "action" } as const;
export function openTaskTab(panel: Pick<ExperimentalPanelController, "openTab">, key: string, threadId?: string): boolean {
  if (!TASK_KEY_PATTERN.test(key)) return false;
  const taskKey = key.toUpperCase();
  const target = { tab: TASK_DETAIL_TAB, params: { taskKey }, title: taskKey };
  return panel.openTab(target) || (!!threadId && openThreadTab(threadId, target));
}

function TaskTabContent({ params, onClose }: { params: unknown; onClose: (taskKey: string) => void }) {
  const taskKey = typeof params === "object" && params !== null && "taskKey" in params && typeof params.taskKey === "string" && TASK_KEY_PATTERN.test(params.taskKey) ? params.taskKey : null;
  if (!taskKey) return <p role="status">No task selected.</p>;
  return <DialogScope className="relative h-full min-h-0"><TasksRefreshProvider><TaskStatusesProvider>
    <div className="h-full overflow-y-auto"><DetailView taskKey={taskKey} surfaceMode="owner" onBack={() => onClose(taskKey)} backLabel="Close task" /></div>
  </TaskStatusesProvider></TasksRefreshProvider></DialogScope>;
}

export function TaskDetailTab({ threadId, params }: { threadId: string; params: unknown }) {
  const panel = experimental_useAppPanel();
  return <ThreadPlanScope.Provider value={threadId}><TaskTabContent params={params} onClose={() => panel.close()} /></ThreadPlanScope.Provider>;
}

/** The card tab beside the Work Board page: related cards and plans open in the panel too, so the main view stays. */
export function PageTaskDetailTab({ params }: { params: unknown }) {
  const panel = experimental_useAppPanel();
  const page = useTasksNavigation();
  const navigation = useMemo<TasksNavigation>(() => ({
    go: (route, options) => {
      if (route.kind === "task" && openPageCardTab(panel, route.taskKey)) return;
      if (route.kind === "plan" && openPlanTab(panel, route.taskKey)) return;
      page.go(route, options);
    },
  }), [panel, page]);
  // The hosted scope makes opening a plan go through this navigation and hands an edit request to the Plan tab.
  return <TasksNavigationContext.Provider value={navigation}><HostedPlanScope.Provider value="page-tab">
    <TaskTabContent params={params} onClose={(taskKey) => closePageCardTab(panel, taskKey)} />
  </HostedPlanScope.Provider></TasksNavigationContext.Provider>;
}
