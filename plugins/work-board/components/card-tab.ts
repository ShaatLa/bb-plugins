import { useCallback } from "react";
import { experimental_useAppPanel, type ExperimentalPanelController } from "@get-bb/plugin-sdk/app";
import { useIsCompactViewport } from "@/components/ui/hooks/use-compact-viewport";
import { useTasksNavigation } from "../shell/routes.js";

/** The card tab of the Work Board page's side panel. */
export const PAGE_CARD_TAB = { id: "task-detail", context: { kind: "nav-panel", panelId: "work-board" }, availability: "action" } as const;

function pageCardTabs(panel: ExperimentalPanelController): { key: string; taskKey: unknown }[] {
  return panel.getTabs().tabs.flatMap(({ key, detail }) =>
    detail.kind === "plugin" && detail.pluginId === "work-board" && detail.tab.id === PAGE_CARD_TAB.id
      ? [{ key, taskKey: (detail.params as { taskKey?: unknown } | null)?.taskKey }]
      : []);
}

/** Shows a card in the page's open side panel, in place of the card shown there. False when the panel is closed or declines. */
export function openPageCardTab(panel: ExperimentalPanelController, taskKey: string): boolean {
  if (!panel.getTabs().open) return false;
  // Read before opening: the host publishes its tab list only after a render.
  const previous = pageCardTabs(panel).filter((tab) => tab.taskKey !== taskKey);
  if (!panel.openTab({ tab: PAGE_CARD_TAB, params: { taskKey }, title: taskKey })) return false;
  for (const tab of previous) panel.closeTab(tab.key);
  return true;
}

/** Closes the panel tab that shows this card; the panel and its other tabs stay. */
export function closePageCardTab(panel: ExperimentalPanelController, taskKey: string): void {
  const open = pageCardTabs(panel).find((tab) => tab.taskKey === taskKey);
  if (open) panel.closeTab(open.key);
}

export type ClickKeys = { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean };

/**
 * Opens a card picked on the board, in the list, in the queue or in the Plan tab: in the side panel when it is open beside
 * the main view, otherwise in the main view. A click with a modifier key, and a compact viewport where the panel covers the main view,
 * always navigate.
 */
export function useOpenCard(): (taskKey: string, click?: ClickKeys) => void {
  const navigation = useTasksNavigation();
  const panel = experimental_useAppPanel();
  const compact = useIsCompactViewport();
  return useCallback((taskKey, click) => {
    const modified = click !== undefined && (click.metaKey || click.ctrlKey || click.shiftKey || click.altKey);
    if (!compact && !modified && openPageCardTab(panel, taskKey)) return;
    navigation.go({ kind: "task", taskKey });
  }, [navigation, panel, compact]);
}
