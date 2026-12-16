import { useEffect } from "react";
import { experimental_useAppPanel, type ExperimentalOpenTabOptions, type ExperimentalPanelController, type ExperimentalThreadContextSegmentInput } from "@get-bb/plugin-sdk/app";

// A thread may have several mounted views; never guess between controllers.
const controllers = new Map<string, Map<symbol, ExperimentalPanelController>>();
export function registerThreadPanel(threadId: string, panel: ExperimentalPanelController): () => void {
  const token = Symbol(threadId);
  const entries = controllers.get(threadId) ?? new Map<symbol, ExperimentalPanelController>();
  entries.set(token, panel);
  controllers.set(threadId, entries);
  return () => {
    entries.delete(token);
    if (entries.size === 0 && controllers.get(threadId) === entries) controllers.delete(threadId);
  };
}
export function openThreadTab(threadId: string, options: ExperimentalOpenTabOptions): boolean {
  const entries = controllers.get(threadId);
  if (!entries || entries.size !== 1) return false;
  return entries.values().next().value!.openTab(options);
}
export function useThreadPanelRegistration({ threadId }: ExperimentalThreadContextSegmentInput): boolean {
  const panel = experimental_useAppPanel();
  useEffect(() => registerThreadPanel(threadId, panel), [threadId, panel]);
  return false;
}
