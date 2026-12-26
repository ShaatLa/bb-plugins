import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { LockChips } from "./lock-chips.js";
import { ManagerQuickSet } from "./manager-quick-set.js";
import { WorkWindow } from "./work-window/index.js";

/**
 * Narrow: name, manager and controls on the first line, the Active / Next button whole on the second. Wide: one line.
 * The empty `1fr` column keeps the manager at the right edge and lets the two names grow and shrink together; the gaps
 * are margins on the cells, so that column costs no width.
 */
const LAYOUT = {
  page: {
    grid: "@[800px]:grid-cols-[minmax(calc(44px+var(--inset,0px)),max-content)_auto_minmax(0px,1fr)_minmax(var(--manager,0px),max-content)_auto]",
    work: "@[800px]:col-start-2 @[800px]:col-end-3 @[800px]:row-start-1 @[800px]:ml-2",
    right: "@[800px]:col-start-4",
    controls: "@[800px]:col-start-5",
  },
  panel: {
    grid: "@[700px]:grid-cols-[minmax(calc(44px+var(--inset,0px)),max-content)_auto_minmax(0px,1fr)_minmax(var(--manager,0px),max-content)_auto]",
    work: "@[700px]:col-start-2 @[700px]:col-end-3 @[700px]:row-start-1 @[700px]:ml-2",
    right: "@[700px]:col-start-4",
    controls: "@[700px]:col-start-5",
  },
};

/**
 * The top bar of the board page and of the thread's right panel: name, Active / Next, then the lock chips and the
 * manager at the right edge, then the surface's own controls (`children`). The first line never wraps: only the
 * names on it are shortened.
 */
export function TopBar({
  surface,
  name,
  projectId,
  className,
  children,
}: {
  surface: "page" | "panel";
  name: ReactNode;
  /** The project whose work and manager the bar shows; without one it holds only the name and the controls. */
  projectId?: string;
  className?: string;
  children: ReactNode;
}) {
  const layout = LAYOUT[surface];
  return (
    <header className={cn("@container flex min-h-11 shrink-0 items-center text-sm", className)}>
      {/* The page on a phone keeps the left of the first line free for bb's sidebar button (`--inset`). */}
      <div className={cn(
        "grid min-w-0 flex-1 grid-cols-[minmax(calc(44px+var(--inset,0px)),max-content)_minmax(0px,1fr)_minmax(var(--manager,0px),max-content)_auto] items-center gap-y-2 px-2 py-[7px] @[480px]:px-3.5",
        surface === "page" && "max-md:[--inset:40px] max-md:pointer-coarse:[--inset:48px] max-md:@[480px]:[--inset:34px] max-md:pointer-coarse:@[480px]:[--inset:42px]",
        projectId && "[--manager:86px] @[480px]:[--manager:88px]",
        layout.grid,
      )}>
        <div className="col-start-1 row-start-1 -ml-1.5 flex min-w-0 items-center overflow-hidden pl-[calc(var(--inset,0px)+0.375rem)]">{name}</div>
        {projectId ? <div className={cn("col-start-1 col-end-[-1] row-start-2 flex", layout.work)}><WorkWindow key={projectId} projectId={projectId} /></div> : null}
        <div className={cn("col-start-3 row-start-1 ml-1.5 flex min-w-0 items-center justify-end gap-2 @[480px]:ml-2", layout.right)}>
          {projectId ? <><LockChips projectId={projectId} /><ManagerQuickSet projectId={projectId} /></> : null}
        </div>
        <div className={cn("col-start-4 row-start-1 ml-1.5 flex items-center gap-1 @[380px]:gap-1.5 @[480px]:ml-2 @[480px]:gap-2", layout.controls)}>{children}</div>
      </div>
    </header>
  );
}
