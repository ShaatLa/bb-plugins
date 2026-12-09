import { useTaskStatuses } from "../../shell/task-statuses.js";
import type { ReactNode } from "react";
import { TaskSearch } from "../../components/task-search.js";
import {
  TASK_PRIORITIES,
  TASK_TYPES,
  type TaskType,
  type TaskPriority,
  type TaskStatus,
} from "../../shared/contract.js";
import { TASK_SORTS, type TaskSort } from "../../shared/pagination.js";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon, type IconName } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { PriorityIcon, StatusIcon } from "./icons.js";
import { transitionDayLabel, useNow, type TransitionDay } from "./transition-day.js";
import {
  PRIORITY_LABELS,
  SORT_LABELS,
  type LabelFilterOption,
} from "./lib.js";

function toggled<T>(values: readonly T[], value: T, checked: boolean): T[] {
  if (checked) return values.includes(value) ? [...values] : [...values, value];
  return values.filter((existing) => existing !== value);
}

function chipTriggerClass(active: boolean): string {
  return cn(
    "flex h-6 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-xs max-md:pointer-coarse:h-8",
    active
      ? "border-border bg-secondary text-foreground"
      : "border-dashed border-border text-muted-foreground hover:border-input hover:text-foreground",
  );
}

function FilterChip({
  icon,
  label,
  selectedNames,
  children,
}: {
  icon: IconName;
  label: string;
  selectedNames: readonly string[];
  children: ReactNode;
}) {
  const active = selectedNames.length > 0;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className={chipTriggerClass(active)}>
          <Icon name={icon} className="size-3" />
          {label}
          {active ? (
            <span className="max-w-48 truncate font-medium @max-md:max-w-24">
              {selectedNames.join(", ")}
            </span>
          ) : null}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-44">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SortChip({
  sort,
  onChange,
}: {
  sort: TaskSort;
  onChange: (sort: TaskSort) => void;
}) {
  const active = sort !== "manual";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className={chipTriggerClass(active)}>
          <Icon name="Sort" className="size-3" />
          Sort
          {active ? (
            <span className="font-medium">{SORT_LABELS[sort]}</span>
          ) : null}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="min-w-44"
        mobileTitle="Sort tasks"
      >
        {TASK_SORTS.map((option) => (
          <DropdownMenuCheckboxItem
            key={option}
            checked={sort === option}
            onCheckedChange={(checked) => {
              if (checked === true) onChange(option);
            }}
          >
            {SORT_LABELS[option]}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export interface ListFilterState {
  unansweredOnly?: boolean;
  type?: TaskType;
  statuses: TaskStatus[];
  priorities: TaskPriority[];
  labelNames: string[];
  /** With a day, the Status filter reads the status a card moved into on that day, not its current one. */
  transitionDay?: TransitionDay;
}

export const EMPTY_FILTERS: ListFilterState = {
  statuses: [],
  priorities: [],
  labelNames: [],
};

export function hasActiveFilters(filters: ListFilterState): boolean {
  return (
    filters.unansweredOnly === true ||
    filters.type !== undefined ||
    filters.transitionDay !== undefined ||
    filters.statuses.length > 0 ||
    filters.priorities.length > 0 ||
    filters.labelNames.length > 0
  );
}

export function ListFilterBar({
  projectId,
  filters,
  onChange,
  sort,
  onSortChange,
  labelOptions,
  taskCount,
}: {
  projectId: string | null;
  filters: ListFilterState;
  onChange: (filters: ListFilterState) => void;
  sort?: TaskSort;
  onSortChange?: (sort: TaskSort) => void;
  labelOptions: readonly LabelFilterOption[];
  taskCount: number | undefined;
}) {
  const { ids: statusIds, label: statusLabel } = useTaskStatuses(projectId);
  const keepOpen = (event: Event) => event.preventDefault();
  const now = useNow();
  const showLabelChip =
    labelOptions.length > 0 || filters.labelNames.length > 0;
  return (
    <div className="flex shrink-0 items-start gap-1.5 border-b border-border-hairline px-3.5 py-1.5">
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
        <button
          type="button"
          aria-pressed={filters.unansweredOnly === true}
          className={chipTriggerClass(filters.unansweredOnly === true)}
          onClick={() =>
            onChange({ ...filters, unansweredOnly: !filters.unansweredOnly })
          }
        >
          <Icon name="FileQuestion" className="size-3" />
          Waiting on me
        </button>
        <FilterChip
          icon="Zap"
          label="Type"
          selectedNames={
            filters.type ? [filters.type === "epic" ? "Epic" : "Task"] : []
          }
        >
          <DropdownMenuCheckboxItem
            checked={filters.type === undefined}
            onCheckedChange={() => onChange({ ...filters, type: undefined })}
          >
            All
          </DropdownMenuCheckboxItem>
          {TASK_TYPES.map((type) => (
            <DropdownMenuCheckboxItem
              key={type}
              checked={filters.type === type}
              onCheckedChange={(checked) =>
                onChange({ ...filters, type: checked ? type : undefined })
              }
            >
              {type === "epic" ? "Epic" : "Task"}
            </DropdownMenuCheckboxItem>
          ))}
        </FilterChip>
        <FilterChip
          icon="Circle"
          label={filters.transitionDay === undefined ? "Status" : "Moved to"}
          selectedNames={filters.statuses.map(
            (status) => statusLabel(status),
          )}
        >
          {statusIds.map((status) => (
            <DropdownMenuCheckboxItem
              key={status}
              checked={filters.statuses.includes(status)}
              onSelect={keepOpen}
              onCheckedChange={(checked) =>
                onChange({
                  ...filters,
                  statuses: toggled(filters.statuses, status, checked === true),
                })
              }
            >
              <span className="flex items-center gap-2">
                <StatusIcon projectId={projectId} status={status} className="size-3" />
                {statusLabel(status)}
              </span>
            </DropdownMenuCheckboxItem>
          ))}
        </FilterChip>
        <FilterChip
          icon="Clock"
          label="Moved on"
          selectedNames={filters.transitionDay === undefined ? [] : [transitionDayLabel(filters.transitionDay, now)]}
        >
          <DropdownMenuCheckboxItem
            checked={filters.transitionDay === undefined}
            onCheckedChange={() => onChange({ ...filters, transitionDay: undefined })}
          >
            Any day
          </DropdownMenuCheckboxItem>
          {(["today", "yesterday"] as const).map((day) => (
            <DropdownMenuCheckboxItem
              key={day}
              checked={filters.transitionDay === day}
              onCheckedChange={() => onChange({ ...filters, transitionDay: day })}
            >
              {transitionDayLabel(day, now)}
            </DropdownMenuCheckboxItem>
          ))}
          <div className="px-2 pb-1 pt-1.5" onKeyDown={(event) => event.stopPropagation()}>
            <input
              type="date"
              aria-label="Moved on date"
              className="h-7 w-full rounded-md border border-input bg-transparent px-2 text-sm text-foreground"
              value={filters.transitionDay !== undefined && filters.transitionDay !== "today" && filters.transitionDay !== "yesterday" ? filters.transitionDay : ""}
              onChange={(event) => {
                if (event.target.value) onChange({ ...filters, transitionDay: event.target.value });
              }}
            />
          </div>
          <p className="max-w-52 px-2 pb-1.5 text-2xs text-muted-foreground">
            Cards that moved on this day. With Moved to, the status they moved into. Renamed statuses match any move only.
          </p>
        </FilterChip>
        <FilterChip
          icon="ArrowUpDown"
          label="Priority"
          selectedNames={filters.priorities.map(
            (priority) => PRIORITY_LABELS[priority],
          )}
        >
          {TASK_PRIORITIES.map((priority) => (
            <DropdownMenuCheckboxItem
              key={priority}
              checked={filters.priorities.includes(priority)}
              onSelect={keepOpen}
              onCheckedChange={(checked) =>
                onChange({
                  ...filters,
                  priorities: toggled(
                    filters.priorities,
                    priority,
                    checked === true,
                  ),
                })
              }
            >
              <span className="flex items-center gap-2">
                <PriorityIcon priority={priority} className="size-3" />
                {PRIORITY_LABELS[priority]}
              </span>
            </DropdownMenuCheckboxItem>
          ))}
        </FilterChip>
        {showLabelChip ? (
          <FilterChip
            icon="ListTodo"
            label="Label"
            selectedNames={filters.labelNames}
          >
            {labelOptions.map((option) => (
              <DropdownMenuCheckboxItem
                key={option.name}
                checked={filters.labelNames.includes(option.name)}
                onSelect={keepOpen}
                onCheckedChange={(checked) =>
                  onChange({
                    ...filters,
                    labelNames: toggled(
                      filters.labelNames,
                      option.name,
                      checked === true,
                    ),
                  })
                }
              >
                <span className="flex items-center gap-2">
                  <span
                    aria-hidden
                    className="size-2 rounded-full"
                    style={{ backgroundColor: option.color }}
                  />
                  {option.name}
                </span>
              </DropdownMenuCheckboxItem>
            ))}
            {filters.labelNames
              .filter(
                (name) => !labelOptions.some((option) => option.name === name),
              )
              .map((name) => (
                <DropdownMenuCheckboxItem
                  key={`stale:${name}`}
                  checked
                  onSelect={keepOpen}
                  onCheckedChange={(checked) =>
                    onChange({
                      ...filters,
                      labelNames: toggled(
                        filters.labelNames,
                        name,
                        checked === true,
                      ),
                    })
                  }
                >
                  <span className="flex items-center gap-2 text-muted-foreground">
                    <span
                      aria-hidden
                      className="size-2 rounded-full bg-muted-foreground/40"
                    />
                    {name}
                    <span className="text-xs">(unavailable)</span>
                  </span>
                </DropdownMenuCheckboxItem>
              ))}
          </FilterChip>
        ) : null}
        {hasActiveFilters(filters) ? (
          <button
            type="button"
            onClick={() => onChange(EMPTY_FILTERS)}
            className="flex h-6 shrink-0 items-center gap-1 rounded-md border border-dashed border-border px-2.5 text-xs text-muted-foreground hover:border-input hover:text-foreground max-md:pointer-coarse:h-8"
          >
            <Icon name="X" className="size-3" />
            Clear
          </button>
        ) : null}
        <div className="ml-3 shrink-0">
          <TaskSearch key={projectId ?? "all"} projectId={projectId} />
        </div>
      </div>
      {sort !== undefined && onSortChange ? (
        <SortChip sort={sort} onChange={onSortChange} />
      ) : null}
      <span className="flex h-6 shrink-0 items-center whitespace-nowrap text-xs tabular-nums text-subtle-foreground max-md:pointer-coarse:h-8">
        {taskCount === undefined
          ? ""
          : `${taskCount} ${taskCount === 1 ? "task" : "tasks"}`}
      </span>
    </div>
  );
}
