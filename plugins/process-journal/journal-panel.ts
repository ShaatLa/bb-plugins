import { useCallback, useEffect, useRef } from "react";
import { experimental_useAppPanel, experimental_usePanelTabs, type ExperimentalPanelTabs } from "@get-bb/plugin-sdk/app";

export const journalPanelTab = {
  id: "journal-board",
  context: { kind: "nav-panel", panelId: "process-journal" },
  availability: "fixed",
} as const;

const panelModeKey = "bb-process-journal:panel-mode";

function launcherWasOpen() {
  try { return window.sessionStorage.getItem(panelModeKey) === "launcher"; }
  catch { return false; }
}

function launcherOnly(tabs: ExperimentalPanelTabs) {
  return tabs.tabs.every(tab => tab.detail.kind === "new-tab")
    && (tabs.selectedKey === null || tabs.tabs.some(tab => tab.key === tabs.selectedKey));
}

function rememberPanel(tabs: ExperimentalPanelTabs) {
  const mode = !tabs.open ? "hidden" : launcherOnly(tabs) ? "launcher" : "live";
  try { window.sessionStorage.setItem(panelModeKey, mode); }
  catch {}
}

type ReturnAttempt = {
  pending: boolean;
  open: boolean;
  selected: string | null;
  destination?: string;
};

function unchanged(attempt: ReturnAttempt, tabs: ExperimentalPanelTabs) {
  return attempt.open === tabs.open && attempt.selected === tabs.selectedKey;
}

export function useJournalPanelReturn(subPath: string) {
  const root = subPath === "" || subPath === "/";
  const panel = experimental_useAppPanel();
  const tabs = experimental_usePanelTabs();
  const attempt = useRef<ReturnAttempt | null>(null);
  const restore = useCallback((returning: ReturnAttempt) => {
    const live = panel.getTabs();
    returning.pending = false;
    if (unchanged(returning, live) && launcherOnly(live)) {
      return panel.openTab({ tab: journalPanelTab });
    }
    return false;
  }, [panel]);
  useEffect(() => {
    if (root) {
      const returning = attempt.current ??= { pending: launcherWasOpen(), open: tabs.open, selected: tabs.selectedKey };
      if (returning.pending && unchanged(returning, tabs)) return;
      returning.pending = false;
    } else {
      const returning = attempt.current;
      attempt.current = null;
      // Open after the route replacement so it cannot displace the tab.
      if (returning?.pending && returning.destination === subPath && restore(returning)) return;
    }
    rememberPanel(tabs);
  }, [root, subPath, tabs, restore]);

  return useCallback((destination?: string) => {
    const returning = attempt.current;
    if (!root || !returning?.pending) return;
    if (destination) returning.destination = destination;
    else if (!restore(returning)) rememberPanel(panel.getTabs());
  }, [root, panel, restore]);
}
