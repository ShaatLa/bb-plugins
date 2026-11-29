import { useCallback, useEffect, useRef } from "react";
import { experimental_useAppPanel, experimental_usePanelTabs, type ExperimentalPanelController, type ExperimentalPanelTabs } from "@get-bb/plugin-sdk/app";

type ProposalTarget = { projectId: string; proposalId: string };
const targetId = /^[A-Za-z0-9_-]{1,200}$/;

function isProposalTarget(value: unknown): value is ProposalTarget {
  return typeof value === "object" && value !== null && Object.keys(value).length === 2
    && "projectId" in value && typeof value.projectId === "string" && targetId.test(value.projectId)
    && "proposalId" in value && typeof value.proposalId === "string" && targetId.test(value.proposalId);
}

export const journalPanelTab = {
  id: "journal-board",
  context: { kind: "nav-panel", panelId: "process-journal" },
  availability: "fixed",
  experimental_target: { validate: isProposalTarget },
} as const;

const panelModeKey = "bb-process-journal:panel-mode";
const lastProposalKey = "bb-process-journal:last-panel-proposal";
const compactViewport = "(max-width: 767px)";

function lastPanelProposal(projectId: string) {
  try {
    const stored: unknown = JSON.parse(window.sessionStorage.getItem(lastProposalKey) ?? "null");
    return isProposalTarget(stored) && stored.projectId === projectId ? stored : undefined;
  } catch { return undefined; }
}

export function forgetPanelProposal(target: ProposalTarget) {
  try {
    if (lastPanelProposal(target.projectId)?.proposalId === target.proposalId) window.sessionStorage.removeItem(lastProposalKey);
  } catch {}
}

export function openJournalProposal(panel: ExperimentalPanelController, target: ProposalTarget) {
  if (!panel.getTabs().open || window.matchMedia?.(compactViewport).matches) return false;
  if (!panel.openTab({ tab: journalPanelTab, target })) return false;
  try { window.sessionStorage.setItem(lastProposalKey, JSON.stringify(target)); }
  catch {}
  return true;
}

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
  projectId?: string;
};

function unchanged(attempt: ReturnAttempt, tabs: ExperimentalPanelTabs) {
  return attempt.open === tabs.open && attempt.selected === tabs.selectedKey;
}

export function useJournalPanelReturn(subPath: string) {
  const root = subPath === "" || subPath === "/";
  const panel = experimental_useAppPanel();
  const tabs = experimental_usePanelTabs();
  const attempt = useRef<ReturnAttempt | null>(null);
  const restore = useCallback((returning: ReturnAttempt, projectId: string) => {
    const live = panel.getTabs();
    returning.pending = false;
    if (unchanged(returning, live) && launcherOnly(live)) {
      const target = lastPanelProposal(projectId);
      return panel.openTab({ tab: journalPanelTab, ...(target && { target }) });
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
      if (returning?.pending && returning.projectId && returning.destination === subPath && restore(returning, returning.projectId)) return;
    }
    rememberPanel(tabs);
  }, [root, subPath, tabs, restore]);

  return useCallback((projectId: string, destination?: string) => {
    const returning = attempt.current;
    if (!root || !returning?.pending) return;
    if (destination) {
      returning.destination = destination;
      returning.projectId = projectId;
    } else if (!restore(returning, projectId)) rememberPanel(panel.getTabs());
  }, [root, panel, restore]);
}
