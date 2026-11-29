import { experimental_useAppPanel } from "@get-bb/plugin-sdk/app";
import { cardPath } from "./paths";

const taskPath = /^\/plugins\/work-board\/work-board\/task\/([^/]+)\/?$/;
const taskKeyPattern = /^[A-Za-z][A-Za-z0-9]{0,9}-\d+$/;
const threadIdPattern = /^thr_[A-Za-z0-9_-]+$/;

export const workBoardTaskTab = {
  id: "work-board-task",
  context: { kind: "nav-panel", panelId: "process-journal" },
  availability: "action",
} as const;

export function workBoardKeyFromLink(href: string) {
  try {
    const rooted = href.startsWith("/") && !href.startsWith("//");
    const url = rooted ? new URL(href, "https://example.com") : new URL(href);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    const match = taskPath.exec(url.pathname);
    if (!match) return undefined;
    const key = decodeURIComponent(match[1]!);
    return taskKeyPattern.test(key) ? key.toUpperCase() : undefined;
  } catch {
    return undefined;
  }
}

export function WorkBoardTaskLink({ taskKey, threadId }: { taskKey: string; threadId: string }) {
  const panel = experimental_useAppPanel();
  return <a href={cardPath(taskKey)} className="underline" onClick={event => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (!taskKeyPattern.test(taskKey) || !threadIdPattern.test(threadId)) return;
    if (panel.openTab({ tab: workBoardTaskTab, title: taskKey, params: { taskKey, threadId } })) event.preventDefault();
  }}>{taskKey}</a>;
}

export function WorkBoardTaskPane({ params }: { params: unknown }) {
  if (params && typeof params === "object" && "taskKey" in params && "threadId" in params
      && typeof params.taskKey === "string" && taskKeyPattern.test(params.taskKey)
      && typeof params.threadId === "string" && threadIdPattern.test(params.threadId)) {
    const { taskKey, threadId } = params;
    return <>
      <div className="peer h-full min-h-0 empty:hidden" data-work-board-host="board" data-thread-id={threadId}
        data-task-key={taskKey} data-task-request="1" />
      <a href={cardPath(taskKey)} className="m-3 inline-block text-sm underline peer-data-[work-board-ready=true]:hidden">
        Open {taskKey} in Work Board
      </a>
    </>;
  }
  return <p className="p-3 text-sm text-muted-foreground">Choose a Work Board task link on a proposal.</p>;
}
