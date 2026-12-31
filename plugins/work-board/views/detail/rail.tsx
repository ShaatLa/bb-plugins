import { useTasksNavigation } from "../../shell/routes";
import { useState, type ReactNode } from "react";
import type {
  Label,
  Project,
  Task,
  TaskPriority,
  TaskStatus,
} from "../../shared/contract.js";
import { TASK_PRIORITIES } from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import { useTasksQuery, useTasksRpc } from "../../shell/data.js";
import {
  PriorityIcon,
  formatDueDate,
} from "./meta.js";
import {
  DUE_DATE_PRESETS,
  localIsoDate,
  PRIORITY_LABELS,
} from "../list/lib.js";
import { EpicPicker } from "../../components/epic-picker.js";
import { DEFAULT_COLOR } from "../manage/shared.js";
import { BbProjectLinkPicker } from "../manage/bb-project-link.js";
import type { BbProjectOption } from "../../shared/contract.js";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { BbLink } from "../../components/bb-link";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

export interface TaskPropertyUpdate {
  status?: TaskStatus;
  type?: Task["type"];
  epicId?: string | null;
  priority?: TaskPriority;
  dueDate?: string | null;
  labelIds?: string[];
}

interface TaskPropertiesProps {
  task: Task;
  project: Project | undefined;
  projects: Project[] | undefined;
  labels: Label[] | undefined;
  onUpdate: (update: TaskPropertyUpdate) => void;
  onMoveToProject: (projectId: string) => void;
  onAddQuestion?: () => void;
}

function LabelChip({ label }: { label: Label }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2 py-0.5 text-2xs text-muted-foreground">
      <span
        aria-hidden
        className="size-1.5 rounded-full"
        style={{ backgroundColor: label.color }}
      />
      {label.name}
    </span>
  );
}

function TypeMenu({
  task,
  onUpdate,
  triggerClassName,
}: {
  task: Task;
  onUpdate: (update: TaskPropertyUpdate) => void;
  triggerClassName: string;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Task type"
          className={triggerClassName}
        >
          <Icon
            name={task.type === "epic" ? "Zap" : "ListTodo"}
            className="size-3.5"
          />
          {task.type === "epic" ? "Epic" : "Task"}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {(["task", "epic"] as const).map((type) => (
          <DropdownMenuItem key={type} onSelect={() => onUpdate({ type })}>
            {type === "epic" ? "Epic" : "Task"}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function PriorityMenu({
  task,
  onUpdate,
  triggerClassName,
}: {
  task: Task;
  onUpdate: (update: TaskPropertyUpdate) => void;
  triggerClassName: string;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className={triggerClassName}>
          <PriorityIcon priority={task.priority} />
          {PRIORITY_LABELS[task.priority]}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {TASK_PRIORITIES.map((priority) => (
          <DropdownMenuItem
            key={priority}
            onSelect={() => onUpdate({ priority })}
          >
            <PriorityIcon priority={priority} />
            {PRIORITY_LABELS[priority]}
            {priority === task.priority ? (
              <Icon name="Check" className="ml-auto size-3.5" />
            ) : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DueDateMenu({
  task,
  labels,
  onUpdate,
  triggerClassName,
}: {
  task: Task;
  labels: Label[] | undefined;
  onUpdate: (update: TaskPropertyUpdate) => void;
  triggerClassName: string;
}) {
  const [open, setOpen] = useState(false);
  const [dates, setDates] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rpc = useTasksRpc();
  const epic = task.type === "epic";
  const ongoingLabel = labels?.find((label) => label.name.toLowerCase() === "ongoing");
  const ongoing = epic && !!ongoingLabel && task.labelIds.includes(ongoingLabel.id);
  const pick = (dueDate: string | null) => {
    onUpdate({ dueDate, ...(epic && ongoingLabel ? {
      labelIds: task.labelIds.filter((id) => id !== ongoingLabel.id),
    } : {}) });
    setOpen(false);
  };
  const pickOngoing = async () => {
    if (saving || !labels) return;
    setSaving(true);
    setError(null);
    try {
      const label = ongoingLabel ?? (await rpc.call("createLabel", {
        projectId: task.projectId, name: "ongoing", color: DEFAULT_COLOR,
      })).label;
      onUpdate({ dueDate: null, labelIds: [...new Set([...task.labelIds, label.id])] });
      setOpen(false);
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Popover open={open} onOpenChange={(next) => { setOpen(next); setDates(false); setError(null); }}>
      <PopoverTrigger asChild>
        <button type="button" className={triggerClassName} aria-label={epic ? "Timeframe" : undefined}>
          {ongoing ? <span aria-hidden className="inline-flex size-3.5 shrink-0 items-center justify-center">∞</span> : <Icon name="Clock" className="size-3.5 shrink-0" />}
          {ongoing ? "Ongoing" : task.dueDate ? formatDueDate(task.dueDate) : epic ? "No deadline" : "Set due date"}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-52 p-2">
        <div className="flex flex-col">
          {epic && !dates ? (
            <>
              <p className="px-2 py-1 text-xs text-muted-foreground">Timeframe</p>
              <button type="button" disabled={saving || !labels} className="rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent disabled:opacity-50" onClick={() => pick(null)}>No deadline</button>
              <button type="button" disabled={saving || !labels} className="rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent disabled:opacity-50" onClick={() => setDates(true)}>Due date…</button>
              <button type="button" disabled={saving || !labels} className="rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent disabled:opacity-50" onClick={() => void pickOngoing()}>Ongoing</button>
            </>
          ) : <>
          {epic ? <button type="button" className="px-2 py-1 text-left text-xs text-muted-foreground hover:text-foreground" onClick={() => setDates(false)}>Back to timeframe</button> : null}
          {DUE_DATE_PRESETS.map(([label, days]) => (
            <button
              key={label}
              type="button"
              className="flex items-center justify-between rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent hover:text-accent-foreground"
              onClick={() => pick(localIsoDate(days))}
            >
              {label}
              <span className="text-xs text-muted-foreground">
                {formatDueDate(localIsoDate(days))}
              </span>
            </button>
          ))}
          <input
            type="date"
            aria-label="Due date"
            className="mt-1 h-7 rounded-md border border-input bg-transparent px-2 text-sm text-foreground"
            value={task.dueDate ?? ""}
            onChange={(event) => {
              if (event.target.value) pick(event.target.value);
            }}
          />
          {task.dueDate ? (
            <button
              type="button"
              className="mt-1 flex items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm text-muted-foreground hover:bg-accent hover:text-accent-foreground"
              onClick={() => pick(null)}
            >
              <Icon name="X" className="size-3.5" />
              Remove due date
            </button>
          ) : null}
          </>}
          {error ? <p role="alert" className="px-2 py-1 text-xs text-destructive">{error}</p> : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function LabelsMenu({
  task,
  labels,
  onUpdate,
  children,
}: {
  task: Task;
  labels: Label[] | undefined;
  onUpdate: (update: TaskPropertyUpdate) => void;
  children: React.ReactNode;
}) {
  const rpc = useTasksRpc();
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);

  const toggle = (labelId: string) => {
    const next = task.labelIds.includes(labelId)
      ? task.labelIds.filter((id) => id !== labelId)
      : [...task.labelIds, labelId];
    onUpdate({ labelIds: next });
  };

  const createLabel = async (name: string) => {
    if (!name || creating) return;
    setCreating(true);
    try {
      const { label } = await rpc.call("createLabel", {
        projectId: task.projectId,
        name,
        color: DEFAULT_COLOR,
      });
      onUpdate({ labelIds: [...task.labelIds, label.id] });
      setQuery("");
    } finally {
      setCreating(false);
    }
  };

  const labelList = labels ?? [];
  return (
    <Popover onOpenChange={(open) => open || setQuery("")}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent className="w-56 p-0" align="start">
        <Command>
          <CommandInput
            placeholder="Add labels…"
            value={query}
            onValueChange={setQuery}
          />
          <CommandList>
            <CommandEmpty
              className={query.trim() !== "" ? "p-1 text-left" : undefined}
            >
              {query.trim() !== "" ? (
                <button
                  type="button"
                  disabled={creating}
                  className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent hover:text-accent-foreground"
                  onClick={() => void createLabel(query.trim())}
                >
                  <Icon name="Plus" className="size-3.5" />
                  Create “{query.trim()}”
                </button>
              ) : (
                "No labels in this project."
              )}
            </CommandEmpty>
            {labels !== undefined && labelList.length === 0 ? (
              <CommandGroup>
                <CommandItem
                  disabled={creating}
                  onSelect={() => {
                    const name = query.trim();
                    if (name) void createLabel(name);
                  }}
                >
                  <Icon name="Plus" className="size-3.5" />
                  New label{query.trim() ? ` “${query.trim()}”` : "…"}
                </CommandItem>
              </CommandGroup>
            ) : null}
            {labelList.length > 0 ? (
              <CommandGroup>
                {labelList.map((label) => (
                  <CommandItem
                    key={label.id}
                    value={label.name}
                    onSelect={() => toggle(label.id)}
                  >
                    <span
                      aria-hidden
                      className="size-2.5 rounded-full"
                      style={{ backgroundColor: label.color }}
                    />
                    <span className="flex-1">{label.name}</span>
                    {task.labelIds.includes(label.id) ? (
                      <Icon name="Check" className="size-3.5" />
                    ) : null}
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

function ProjectSwatch({ project }: { project: Project | undefined }) {
  return (
    <span
      aria-hidden
      className="size-3 shrink-0 rounded-sm"
      style={{ backgroundColor: project?.color }}
    />
  );
}

function ProjectMenu({
  task,
  project,
  projects,
  onMoveToProject,
  triggerClassName,
}: {
  task: Task;
  project: Project | undefined;
  projects: Project[] | undefined;
  onMoveToProject: (projectId: string) => void;
  triggerClassName: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Move to project"
          className={triggerClassName}
        >
          <ProjectSwatch project={project} />
          <span className="truncate">{project?.name ?? "…"}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-56 p-0" align="start">
        <Command>
          <CommandInput placeholder="Move to project…" />
          <CommandList>
            <CommandEmpty>No matching projects.</CommandEmpty>
            <CommandGroup>
              {(projects ?? []).map((candidate) => (
                <CommandItem
                  key={candidate.id}
                  value={`${candidate.name} ${candidate.prefix}`}
                  onSelect={() => {
                    setOpen(false);
                    if (candidate.id !== task.projectId) {
                      onMoveToProject(candidate.id);
                    }
                  }}
                >
                  <ProjectSwatch project={candidate} />
                  <span className="flex-1 truncate">{candidate.name}</span>
                  {candidate.id === task.projectId ? (
                    <Icon name="Check" className="size-3.5" />
                  ) : (
                    <span className="text-2xs text-muted-foreground">
                      {candidate.prefix}
                    </span>
                  )}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

function DispatchTargetMenu({
  project,
  onError,
  triggerClassName,
}: {
  project: Project;
  onError: (message: string) => void;
  triggerClassName: string;
}) {
  const rpc = useTasksRpc();
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<string | null>(null);
  // Read on open, or at once when a linked project's name is shown in the trigger.
  const bbProjectsQuery = useTasksQuery(
    async (query) => (await query.call("listBbProjects")).bbProjects,
    ["projects:changed"],
    [],
    { enabled: open || project.linkedBbProjectId !== null },
  );
  const bbProjects: readonly BbProjectOption[] = bbProjectsQuery.data ?? [];
  const [saving, setSaving] = useState(false);
  const linkedBbProjectId = project.linkedBbProjectId;
  const linkedName = bbProjects.find(
    (candidate) => candidate.id === linkedBbProjectId,
  )?.name;

  const save = async (linkedId: string | null) => {
    if (saving) return;
    setSaving(true);
    try {
      await rpc.call("updateProject", {
        projectId: project.id,
        linkedBbProjectId: linkedId,
      });
      setOpen(false);
    } catch (saveError) {
      onError(errorMessage(saveError));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setSelection(linkedBbProjectId);
        setOpen(next);
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Edit dispatch target"
          className={triggerClassName}
        >
          <Icon name="ArrowUpRight" className="size-3.5 shrink-0" />
          {linkedBbProjectId !== null ? (
            <span className="truncate" title={linkedBbProjectId}>
              {linkedName ?? linkedBbProjectId}
            </span>
          ) : (
            <span className="truncate text-muted-foreground">
              Link a bb project…
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-3">
        <BbProjectLinkPicker
          value={selection}
          onChange={setSelection}
          bbProjects={bbProjects}
          noneLabel={linkedBbProjectId !== null ? "Unlink" : "Not linked"}
        />
        <div className="mt-2.5 flex items-center justify-between gap-2">
          {linkedBbProjectId !== null ? (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 text-muted-foreground"
              disabled={saving}
              onClick={() => void save(null)}
            >
              <Icon name="X" className="size-3.5" />
              Unlink
            </Button>
          ) : (
            <span />
          )}
          <Button
            size="sm"
            className="h-7"
            disabled={saving}
            onClick={() => void save(selection)}
          >
            Save
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

const RAIL_ROW_CLASS =
  "-mx-1.5 flex w-[calc(100%+0.75rem)] items-center gap-2 rounded-md px-1.5 py-1 text-left text-sm hover:bg-state-hover";

export function PropertiesRail({
  activityStatus,
  task,
  project,
  projects,
  labels,
  onUpdate,
  onMoveToProject,
  onError,
  onAddQuestion,
  className,
  children,
}: TaskPropertiesProps & {
  onError: (message: string) => void;
  className?: string;
  children?: ReactNode;
  activityStatus?: ReactNode;
}) {
  const taskLabels = (labels ?? []).filter((label) =>
    task.labelIds.includes(label.id),
  );
  const navigation = useTasksNavigation();
  return (
    <aside
      aria-label="Task details"
      className={cn(
        "w-56 min-w-0 shrink-0 px-4 py-10 @[45rem]:w-64 @5xl:w-80",
        className,
      )}
    >
      {activityStatus}
      <div>
        <h2 className="mb-1.5 text-xs font-semibold text-muted-foreground">
          Properties
        </h2>
        <TypeMenu
          task={task}
          onUpdate={onUpdate}
          triggerClassName={RAIL_ROW_CLASS}
        />
        {task.type !== "epic" && task.parentTaskId === null ? (
          <EpicPicker
            projectId={task.projectId}
            value={task.epicId}
            onChange={(epicId) => onUpdate({ epicId })}
            onOpen={(taskKey) => navigation.go({ kind: "task", taskKey })}
            className={RAIL_ROW_CLASS}
          />
        ) : null}
        <PriorityMenu
          task={task}
          onUpdate={onUpdate}
          triggerClassName={RAIL_ROW_CLASS}
        />
        <DueDateMenu
          task={task}
          labels={labels}
          onUpdate={onUpdate}
          triggerClassName={RAIL_ROW_CLASS}
        />
        {onAddQuestion ? (
          <button
            type="button"
            className={RAIL_ROW_CLASS}
            onClick={onAddQuestion}
          >
            <Icon name="FileQuestion" className="size-3.5" />
            Add question
          </button>
        ) : null}

        <div className="mb-1 mt-3 text-2xs font-semibold text-muted-foreground">
          Labels
        </div>
        <div className="flex flex-wrap items-center gap-1 py-0.5">
          {taskLabels.map((label) => (
            <LabelChip key={label.id} label={label} />
          ))}
          <LabelsMenu task={task} labels={labels} onUpdate={onUpdate}>
            <button
              type="button"
              aria-label="Edit labels"
              className="inline-flex items-center rounded-md border border-dashed border-border px-1.5 py-0.5 text-muted-foreground hover:border-input hover:text-foreground"
            >
              <Icon name="Plus" className="size-3" />
            </button>
          </LabelsMenu>
        </div>

        <div className="mb-1 mt-3 text-2xs font-semibold text-muted-foreground">
          Project
        </div>
        <ProjectMenu
          task={task}
          project={project}
          projects={projects}
          onMoveToProject={onMoveToProject}
          triggerClassName={RAIL_ROW_CLASS}
        />

        {task.source || task.origin ? (
          <TaskSourceLink source={task.source} origin={task.origin} className="mt-3" />
        ) : null}

        {!task.archivedAt ? (
          <>
            <div className="mb-1 mt-3 text-2xs font-semibold text-muted-foreground">
              Dispatch target
            </div>
            {project !== undefined ? (
              <DispatchTargetMenu
                project={project}
                onError={onError}
                triggerClassName={RAIL_ROW_CLASS}
              />
            ) : (
              <div className="py-0.5 text-sm text-muted-foreground">…</div>
            )}
          </>
        ) : null}
      </div>
      {children}
    </aside>
  );
}

/** Where the card came from, as its creating plugin gave it. Read-only: nobody types a source in. */
export function TaskSourceLink({ source, origin, className }: {
  source?: Task["source"]; origin?: Task["origin"]; className?: string;
}) {
  const navigation = useTasksNavigation();
  const href = source?.url ?? origin?.url;
  const isCard = origin?.kind === "card" && !!origin.cardKey;
  const title = source?.label ?? (origin?.kind === "card" ? `Card ${origin.cardKey ?? ""}` : origin?.kind === "plugin" ? origin.note ?? "Plugin" : origin?.kind === "owner" ? "Owner" : "Session");
  const note = origin?.kind === "card" ? [origin.cardTitle, origin.note].filter(Boolean).join(" · ") : origin?.kind === "plugin" ? undefined : origin?.note;
  const content = <>
    <span className="mt-0.5 w-3 shrink-0 text-muted-foreground">{(href || isCard) && <Icon name="ArrowUpRight" className="size-3" />}</span>
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm font-medium text-foreground">Source · {title}</span>
      {note && <span className="block break-words text-xs text-muted-foreground">{note}</span>}
      {href && <span className="block truncate text-xs text-primary">{href}</span>}
    </span>
  </>;
  const classes = cn("flex w-full min-w-0 items-start gap-2 rounded-md border border-border bg-secondary px-2.5 py-1.5 text-left", className);
  if (isCard) return <Button type="button" variant="ghost" className={cn(classes, "h-auto justify-start whitespace-normal")} onClick={() => navigation.go({ kind: "task", taskKey: origin!.cardKey! })}>{content}</Button>;
  return href ? <BbLink href={href} rel="noopener noreferrer" className={classes}>{content}</BbLink> : <div className={classes}>{content}</div>;
}

const DETAILS_COLLAPSED_KEY = "bb-work-board:detail-details-collapsed";

/** The rail's sections for a narrow task view, shown right after the inline properties. */
export function DetailsSection({
  project,
  archived,
  onError,
  children,
}: {
  project: Project | undefined;
  archived: boolean;
  onError: (message: string) => void;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(() => {
    try { return window.localStorage.getItem(DETAILS_COLLAPSED_KEY) !== "1"; }
    catch { return true; }
  });
  const toggle = () => {
    setOpen(!open);
    try { window.localStorage.setItem(DETAILS_COLLAPSED_KEY, open ? "1" : "0"); }
    catch { /* The choice only stays for this view when storage is unavailable. */ }
  };
  return (
    <section aria-label="Details" className="mb-4">
      <button
        type="button"
        aria-expanded={open}
        className="mb-1.5 flex items-center gap-1 text-xs font-semibold text-muted-foreground hover:text-foreground"
        onClick={toggle}
      >
        <Icon name={open ? "ChevronDown" : "ChevronRight"} className="size-3" />
        Details
      </button>
      <div className={cn(!open && "hidden")}>
        {!archived ? (
          <>
            <div className="mb-1 text-2xs font-semibold text-muted-foreground">
              Dispatch target
            </div>
            {project !== undefined ? (
              <DispatchTargetMenu
                project={project}
                onError={onError}
                triggerClassName={RAIL_ROW_CLASS}
              />
            ) : (
              <div className="py-0.5 text-sm text-muted-foreground">…</div>
            )}
          </>
        ) : null}
        {children}
      </div>
    </section>
  );
}

const CHIP_CLASS =
  "inline-flex items-center gap-1.5 rounded-md border border-border bg-secondary px-2.5 py-0.5 text-xs text-foreground hover:border-input";

export function InlineProperties({
  task,
  project,
  projects,
  labels,
  onUpdate,
  onMoveToProject,
  onAddQuestion,
  className,
}: TaskPropertiesProps & {
  className?: string;
}) {
  const navigation = useTasksNavigation();
  const taskLabels = (labels ?? []).filter((label) =>
    task.labelIds.includes(label.id),
  );
  return (
    <div className={cn("flex flex-wrap items-center gap-1.5", className)}>
      <ProjectMenu
        task={task}
        project={project}
        projects={projects}
        onMoveToProject={onMoveToProject}
        triggerClassName={CHIP_CLASS}
      />
      <TypeMenu task={task} onUpdate={onUpdate} triggerClassName={CHIP_CLASS} />
      {task.type !== "epic" && task.parentTaskId === null ? (
        <EpicPicker
          projectId={task.projectId}
          value={task.epicId}
          onChange={(epicId) => onUpdate({ epicId })}
            onOpen={(taskKey) => navigation.go({ kind: "task", taskKey })}
          className={CHIP_CLASS}
        />
      ) : null}
      <PriorityMenu
        task={task}
        onUpdate={onUpdate}
        triggerClassName={CHIP_CLASS}
      />
      <DueDateMenu
        task={task}
        labels={labels}
        onUpdate={onUpdate}
        triggerClassName={CHIP_CLASS}
      />
      {onAddQuestion ? (
        <button type="button" className={CHIP_CLASS} onClick={onAddQuestion}>
          <Icon name="FileQuestion" className="size-3.5" />
          Add question
        </button>
      ) : null}
      {taskLabels.map((label) => (
        <LabelChip key={label.id} label={label} />
      ))}
      <LabelsMenu task={task} labels={labels} onUpdate={onUpdate}>
        <button
          type="button"
          aria-label="Edit labels"
          className="inline-flex items-center rounded-md border border-dashed border-border px-2 py-1 text-muted-foreground hover:border-input hover:text-foreground"
        >
          <Icon name="Plus" className="size-3" />
        </button>
      </LabelsMenu>
    </div>
  );
}
