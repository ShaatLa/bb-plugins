import { createContext, useCallback, useContext } from "react";
import { experimental_useAppPanel, useBbNavigate, type ExperimentalPanelController } from "@get-bb/plugin-sdk/app";
import { openThreadTab } from "../../components/thread-panel-controller.js";
import { PANEL_PATH, tasksRouteToSubPath, useTasksNavigation } from "../../shell/routes.js";

export const PLAN_TAB_ID = "plan";
export const PLAN_THREAD_TAB = { id: PLAN_TAB_ID, context: { kind: "thread" }, availability: "action" } as const;
export const PLAN_NAV_TAB = { id: PLAN_TAB_ID, context: { kind: "nav-panel", panelId: "work-board" }, availability: "action" } as const;
export const planTabTitle = (taskKey: string) => `Plan · ${taskKey}`;
export function openPlanTab(panel: Pick<ExperimentalPanelController, "openTab">, taskKey: string): boolean {
  return panel.openTab({ tab: PLAN_NAV_TAB, params: { taskKey }, title: planTabTitle(taskKey) });
}

// Hosts supply an instance-specific scope; page tabs never consume central requests.
export const HostedPlanScope = createContext<string | null>(null);
export const ThreadPlanScope = createContext<string | null>(null);
export const threadPlanScope = (threadId: string, taskKey: string) => `thread:${threadId}:${taskKey.toUpperCase()}`;
const editRequests = new Map<string, string>();
const editListeners = new Set<() => void>();
const hostedReadEpochs = new Map<string, number>();
export function hostedReadEpoch(scope: string): number { return hostedReadEpochs.get(scope) ?? 0; }
export function invalidateHostedPlanIntent(scope: string) {
  hostedReadEpochs.set(scope, hostedReadEpoch(scope) + 1);
  clearPlanEditRequest(scope);
}
export function releaseHostedPlanScope(scope: string) {
  clearPlanEditRequest(scope);
  hostedReadEpochs.delete(scope);
}
type ThreadView = { visible: () => boolean; deliver: () => void; cancel: () => void };
const threadViews = new Map<string, Map<symbol, ThreadView>>();
const scheduled = new Set<string>();
// A view already visible before navigation can belong to another pane. Only a
// newly mounted view or one that becomes visible can be the destination.
const priorVisible = new Map<string, Set<symbol>>();
function scheduleThreadIntent(scope: string) {
  if (scheduled.has(scope)) return;
  scheduled.add(scope);
  queueMicrotask(() => {
    scheduled.delete(scope);
    if (!editRequests.has(scope)) return;
    const views = threadViews.get(scope);
    if (!views || ![...views.values()].some(view => view.visible())) return;
    if (views.size !== 1) { editRequests.delete(scope); priorVisible.delete(scope); return; }
    const [token, view] = views.entries().next().value!;
    if (!view.visible() || priorVisible.get(scope)?.has(token)) return;
    editRequests.delete(scope);
    priorVisible.delete(scope);
    view.deliver();
  });
}
export function registerThreadPlanView(scope: string, view: ThreadView): () => void {
  const token = Symbol(scope);
  const views = threadViews.get(scope) ?? new Map<symbol, ThreadView>();
  views.set(token, view);
  threadViews.set(scope, views);
  scheduleThreadIntent(scope);
  return () => {
    views.delete(token);
    clearPlanEditRequest(scope);
    if (!views.size && threadViews.get(scope) === views) threadViews.delete(scope);
  };
}
export function showThreadPlanView(scope: string) { scheduleThreadIntent(scope); }
export function requestPlanEdit(taskKey: string, scope = "central") {
  editRequests.set(scope, taskKey);
  if (scope.startsWith("thread:")) {
    priorVisible.set(scope, new Set([...threadViews.get(scope)?.entries() ?? []].filter(([, view]) => view.visible()).map(([token]) => token)));
    scheduleThreadIntent(scope);
  }
  else for (const listener of [...editListeners]) listener();
}
export function takePlanEditRequest(taskKey: string, scope = "central"): boolean {
  if (editRequests.get(scope) !== taskKey) return false;
  editRequests.delete(scope);
  priorVisible.delete(scope);
  return true;
}
export function clearPlanEditRequest(scope: string) {
  editRequests.delete(scope);
  priorVisible.delete(scope);
  for (const view of threadViews.get(scope)?.values() ?? []) view.cancel();
}
export function retainPlanEditRequest(scope: string, taskKey: string | null) {
  if (editRequests.get(scope) !== taskKey) clearPlanEditRequest(scope);
}
export function subscribePlanEditRequests(listener: () => void): () => void {
  editListeners.add(listener);
  return () => void editListeners.delete(listener);
}
export function useOpenPlan(): (taskKey: string, options?: { edit?: boolean }) => void {
  const hostedScope = useContext(HostedPlanScope);
  const threadId = useContext(ThreadPlanScope);
  const panel = experimental_useAppPanel();
  const navigation = useTasksNavigation();
  const navigate = useBbNavigate();
  return useCallback((taskKey, options) => {
    taskKey = taskKey.toUpperCase();
    const scope = hostedScope ?? (threadId ? threadPlanScope(threadId, taskKey) : "central");
    clearPlanEditRequest(scope);
    if (hostedScope) {
      if (options?.edit) requestPlanEdit(taskKey, scope);
      navigation.go({ kind: "plan", taskKey });
    } else if (threadId) {
      if (options?.edit) requestPlanEdit(taskKey, scope);
      const target = { tab: PLAN_THREAD_TAB, params: { taskKey }, title: planTabTitle(taskKey) };
      const opened = panel.openTab(target) || openThreadTab(threadId, target);
      if (!opened) clearPlanEditRequest(scope);
    } else {
      if (options?.edit) requestPlanEdit(taskKey, scope);
      navigate.toPluginPanel(PANEL_PATH, { subPath: tasksRouteToSubPath({ kind: "plan", taskKey }) });
    }
  }, [hostedScope, threadId, panel, navigation, navigate]);
}
