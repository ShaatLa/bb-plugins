import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { TasksSettings } from "./views/settings.js";
import { TasksAppShell } from "./shell/app-shell.js";
import { useOpenTasksBadge } from "./shell/open-tasks-badge.js";
import { TasksNavigationPanel } from "./shell/navigation-panel.js";
import { KanbanGlyph, KANBAN_ICON } from "./shell/kanban-icon.js";
import { PLAN_NAV_TAB, PLAN_THREAD_TAB } from "./views/plan/open.js";
import { PlanTabPanel, ThreadPlanTabPanel } from "./views/plan/tab.js";
import { PageTaskDetailTab, TASK_DETAIL_TAB, TaskDetailTab } from "./views/embed/task-tab.js";
import { PAGE_CARD_TAB } from "./components/card-tab.js";
import { useThreadPanelRegistration } from "./components/thread-panel-controller.js";
import { TaskLinkMarker } from "./components/task-link-interceptor.js";
import { TaskDirectiveCard } from "./views/embed/index.js";
import { WorkBoardHosts } from "./views/embed/hosts.js";
import { StatusGlyph } from "./components/status-icon.js";
import { STATUS_ICONS, STATUS_ICON_NAME_PREFIX } from "./shared/statuses.js";

export default definePluginApp((app) => {
  // Other plugins draw status glyphs by name; threadTasks returns the name and color.
  for (const { id } of STATUS_ICONS)
    app.experimental_icons.register({ name: STATUS_ICON_NAME_PREFIX + id, component: ({ className }) => <StatusGlyph glyph={id} className={className} /> });
  app.experimental_icons.register({ name: KANBAN_ICON, component: KanbanGlyph });
  app.slots.settingsSection({
    id: "settings",
    title: "Work Board",
    description: "Projects, workflows and GitHub synchronization for work shared by people and AI agents.",
    component: () => <TasksSettings surfaceMode="owner" />,
  });
  app.slots.navPanel({
    id: "work-board",
    title: "Work Board",
    icon: KANBAN_ICON,
    path: "work-board",
    component: TasksAppShell,
    experimental_useBadge: useOpenTasksBadge,
  });
  // Page tab ids stay stable so saved page layouts survive.
  app.slots.experimental_tab({
    context: { kind: "nav-panel", panelId: "work-board" },
    availability: "fixed",
    id: "navigation",
    title: "Navigation",
    icon: "ListTodo",
    component: TasksNavigationPanel,
    layout: "flush",
  });
  app.slots.experimental_tab({ ...PLAN_NAV_TAB, title: "Plan", icon: "FileText", component: PlanTabPanel, layout: "flush" });
  app.slots.experimental_tab({ ...PLAN_THREAD_TAB, title: "Plan", icon: "FileText", component: ThreadPlanTabPanel, layout: "flush" });
  app.slots.experimental_tab({ ...TASK_DETAIL_TAB, title: "Task", icon: "ListTodo", component: TaskDetailTab, layout: "flush" });
  app.slots.experimental_tab({ ...PAGE_CARD_TAB, title: "Task", icon: "ListTodo", component: PageTaskDetailTab, layout: "flush" });
  app.slots.experimental_threadContextSegment({ id: "thread-panel-controller", title: "Work Board", group: "9_work-board", summary: () => null, useVisible: useThreadPanelRegistration });
  app.slots.experimental_messageMetadata({ id: "task-links", component: TaskLinkMarker });
  app.slots.messageDirective({ id: "task", component: TaskDirectiveCard });
  app.slots.experimental_appOverlay({ id: "board-hosts", component: WorkBoardHosts });
});
