import { useEffect, useRef } from "react";
import { experimental_useAppPanel, type ExperimentalMessageMetadataProps } from "@get-bb/plugin-sdk/app";
import { TASK_KEY_PATTERN } from "../views/embed/index.js";
import { openTaskTab } from "../views/embed/task-tab.js";
import { PLAN_THREAD_TAB, planTabTitle, clearPlanEditRequest, threadPlanScope } from "../views/plan/open.js";

const TASK_LINK = /^\/plugins\/work-board\/work-board\/task\/([^/?#]+)(\/plan)?\/?$/;

// Private bb renderer details: these attributes are not SDK contracts. Fail closed
// if the renderer changes, or if nested windows/rows make the surface ambiguous.
const WINDOW = "[data-thread-window]";
const ROW = "[data-timeline-row-id]";
const LIST = "[data-timeline-row-list]";
// bb sets both attributes on a plugin root. Name both: bb serves slower legacy styles to a bundle that names only the first.
const PLUGIN_ROOT = "[data-bb-plugin-root], [data-bb-plugin]";
const MARKER = "[data-work-board-message-marker]";

function ancestors(element: Element, selector: string): Element[] {
  const result: Element[] = [];
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (node.matches(selector)) result.push(node);
  }
  return result;
}

export function TaskLinkMarker({ message }: ExperimentalMessageMetadataProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const panel = experimental_useAppPanel();
  const current = useRef(panel);
  current.current = panel;
  useEffect(() => {
    const marker = ref.current;
    if (!marker) return;
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!anchor || anchor.hasAttribute("download") || (anchor.getAttribute("target") && anchor.getAttribute("target") !== "_self")) return;
      const rows = ancestors(anchor, ROW);
      const windows = ancestors(anchor, WINDOW);
      const lists = ancestors(anchor, LIST);
      if (lists.length !== 1 || lists[0]!.getAttribute("data-timeline-row-list") !== "top-level") return;
      if (ancestors(marker, LIST).length !== 1 || marker.closest(LIST) !== lists[0]) return;
      if (anchor.closest(PLUGIN_ROOT) || windows[0]?.closest(PLUGIN_ROOT)) return;
      if (rows.length !== 1 || windows.length !== 1 || ancestors(marker, ROW).length !== 1 || ancestors(marker, WINDOW).length !== 1) return;
      if (marker.closest(ROW) !== rows[0] || marker.closest(WINDOW) !== windows[0]) return;
      const markers = rows[0]!.querySelectorAll(MARKER);
      if (markers.length !== 1 || markers[0] !== marker) return;
      let url: URL;
      try { url = new URL(anchor.getAttribute("href")!, document.baseURI); } catch { return; }
      if (url.origin !== new URL(document.baseURI).origin) return;
      const match = url.pathname.match(TASK_LINK);
      if (!match) return;
      let key: string;
      try { key = decodeURIComponent(match[1]!); } catch { return; }
      if (!TASK_KEY_PATTERN.test(key)) return;
      key = key.toUpperCase();
      if (match[2]) clearPlanEditRequest(threadPlanScope(message.threadId, key));
      const opened = match[2]
        ? current.current.openTab({ tab: PLAN_THREAD_TAB, params: { taskKey: key }, title: planTabTitle(key) })
        : openTaskTab(current.current, key);
      if (opened) { event.preventDefault(); event.stopPropagation(); }
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [message.threadId, message.id]);
  return <span hidden ref={ref} data-work-board-message-marker={message.threadId} />;
}
