import { useRef, useState, type KeyboardEvent } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { useTasksNavigation } from "../../shell/routes";
import { ActiveSection } from "./active";
import { useActiveLimit } from "./limit";
import { QueueSections, useProjectQueue } from "./queue";

/** Up and Down walk the cards of the whole window, Home and End go to its ends. */
function walk(event: KeyboardEvent<HTMLDivElement>) {
  if (event.defaultPrevented || event.altKey || !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
  const target = event.target as HTMLElement;
  if (!target.matches("[data-card]")) return;
  event.preventDefault();
  const cards = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[data-card]"));
  const at = event.key === "Home" ? 0 : event.key === "End" ? cards.length - 1 : cards.indexOf(target) + (event.key === "ArrowUp" ? -1 : 1);
  cards[at]?.focus();
}

/** The one window about a project's cards at work: who holds a slot, who comes back, and who starts next. */
export function WorkWindow({ projectId }: { projectId: string }) {
  const navigation = useTasksNavigation();
  const contentRef = useRef<HTMLDivElement>(null);
  // Before the limit: the board reads the same queue while it opens, and the two share one read.
  const queue = useProjectQueue(projectId, contentRef);
  const limit = useActiveLimit(projectId);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [boundary, setBoundary] = useState<Element>();
  // Only a keyboard opening takes the focus to a card: after a pointer one the first row would look chosen.
  const byKeyboard = useRef(false);

  const change = (value: boolean) => {
    setOpen(value);
    if (!value) return;
    setBoundary(triggerRef.current?.closest("[data-dialog-scope]") ?? undefined);
    void queue.query.refresh();
  };
  const openCard = (taskKey: string) => {
    setOpen(false);
    navigation.go({ kind: "task", taskKey });
  };

  const data = limit.data;
  const count = data ? `${data.count}${data.limit === null ? "" : ` of ${data.limit}`}` : "…";
  // Part of the limit is taken off because of the Slots queue.
  const arrow = data && data.auto.slotsCut > 0 ? " ↓" : "";
  const listed = queue.query.data && !queue.query.error;
  const total = queue.returning.length + queue.ready.length + queue.waiting.length;
  const next = listed ? queue.next : undefined;
  const tail = next ? "" : !listed ? (queue.query.error ? "Unavailable" : "Loading…") : total ? `${total} waiting` : "Queue empty";

  return (
    <Popover open={open} onOpenChange={change}>
      <span className="-my-0.5 ml-2 flex max-w-full shrink-0 items-center py-0.5">
        <PopoverTrigger asChild>
          <Button ref={triggerRef} type="button" size="sm" variant="outline"
            aria-label={`Active cards ${count}, ${next ? `next ${next.key}` : tail.toLowerCase()}`}
            onClick={(event) => { byKeyboard.current = event.detail === 0; }}
            onKeyDown={(event) => { if (event.key === "ArrowDown") { event.preventDefault(); byKeyboard.current = true; change(true); } }}
            className={cn("h-6 min-w-0 max-w-full gap-1.5 overflow-hidden whitespace-nowrap rounded-md px-2 text-xs font-normal shadow-none", data?.overLimit && "border-warning")}>
            {/* A narrow header keeps the numbers and the next key; the accessible name still says it. */}
            <span className="hidden text-muted-foreground @sm:inline">Active</span>
            <span data-state={data?.overLimit ? "warning" : undefined} className={cn("font-medium tabular-nums", data?.overLimit && "text-warning")}>{count}{arrow}</span>
            <span aria-hidden className="h-3.5 w-px shrink-0 bg-border" />
            {next ? <>
              <span className="text-muted-foreground">Next</span>
              <span className="min-w-0 truncate font-medium">{next.key}</span>
              {total > 1 ? <span className="text-muted-foreground">+{total - 1}</span> : null}
            </> : <span className="min-w-0 truncate text-muted-foreground">{tail}</span>}
            <Icon name="ChevronDown" className="size-3 shrink-0 text-muted-foreground" />
          </Button>
        </PopoverTrigger>
      </span>
      <PopoverContent ref={contentRef} align="start" collisionBoundary={boundary} collisionPadding={8} mobileTitle="Cards" aria-label="Cards" onKeyDown={walk}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          const card = byKeyboard.current ? contentRef.current?.querySelector<HTMLElement>("[data-card]") : null;
          (card ?? contentRef.current)?.focus();
        }}
        className="max-h-[min(85vh,var(--radix-popover-content-available-height,85vh))] w-[30rem] max-w-[var(--radix-popover-content-available-width,100%)] overflow-x-hidden overflow-y-auto overscroll-contain p-0 text-xs">
        {/* The limit opens above the rows: a scrolled window comes back to it. */}
        <ActiveSection projectId={projectId} limit={limit} errors={[queue.query.error, queue.error]} onOpenCard={openCard}
          onExpand={() => { if (contentRef.current) contentRef.current.scrollTop = 0; }} />
        <QueueSections projectId={projectId} queue={queue} startCap={data && data.limit !== null ? data.startCap : undefined} onOpenCard={openCard} />
      </PopoverContent>
    </Popover>
  );
}
