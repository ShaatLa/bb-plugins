import { GitSyncSettings } from "./git-sync-settings";
import { GeneralSettings } from "./general-settings";
import { InfoButton, SelectRow, SettingsCard, SwitchRow, useSaveStatus } from "./settings-card";
import { SETTINGS_MARKER, useHideNativeSettings } from "./native-settings";
import { AttentionSettings } from "./attention-settings";
import { ActiveLimitSettings } from "../components/active-limit";
import { LimitInputRow } from "../components/limit-input-row";
import { SessionRolesSettings } from "./session-roles-settings";
import { StaffingSettings } from "./staffing-settings";
import { ChecksSettings } from "./checks-settings";
import { TasksRefreshProvider } from "../shell/refresh.js";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@/components/ui/select";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentType } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Icon } from "@/components/ui/icon";
import { COLOR_PALETTE } from "../shared/colors.js";
import { StatusIcon, StatusColorDot } from "../components/status-icon.js";
import { useProjects, useTasksQuery, useTasksRpc } from "../shell/data.js";
import {
  DEFAULT_TASK_STATUSES,
  STALE_STATUSES,
  statusLabel,
  STATUS_ICONS,
  statusIconSchema,
  taskStatusesSchema,
  type TaskStatusDefinition,
} from "../shared/statuses.js";
import type { Project } from "../shared/contract.js";
import { errorMessage } from "../shared/errors.js";
import type { archiveSettingSchema, autoArchiveAfterDaysSchema, planExemptionPolicySchema, planningSchema, statusNotificationsSchema, staleIdleThresholdSchema } from "../shared/project-settings";
import type { z } from "zod";
import { NewProjectDialog } from "./manage/new-project-dialog.js";
import { DeleteStatusDialog, type StatusDeletion } from "./status-delete-dialog.js";
import { addRows, newAddition, statusStore, withDrafts, writeThrough, writeStatuses } from "./status-drafts.js";
import { useDraftStore } from "./settings-drafts.js";
import { deletionPlan } from "../shared/status-delete.js";
import { resolveRoles } from "../shared/status-roles.js";
import { effectiveInProgressStatus, getWorkflowPolicy, isClosedStatus, workflowPolicySchema } from "../shared/workflow-policy.js";

/**
 * A name saves when its field is left or on Enter; a new status waits for an explicit add; icon, color, order and
 * removal are written at once. Every write goes through the project's status store, one at a time, each on the latest
 * stored statuses, so the drafts survive them and the store keeps writing after this editor is closed.
 */
function ProjectStatuses({ project }: { project: Project }) {
  const rpc = useTasksRpc();
  const store = statusStore(project.id);
  const { drafts, saving, saved: didSave } = useDraftStore(store);
  const { renames, additions } = drafts;
  const stored = project.statuses ?? DEFAULT_TASK_STATUSES;
  // The store owns the baseline (the last write's result); the project's statuses replace it only when they change.
  const [persisted, setPersisted] = useState<TaskStatusDefinition[]>(store.deps.base ?? stored);
  Object.assign(store.deps, { projectId: project.id, rpc, policy: project.workflowPolicy, onSaved: setPersisted });
  store.deps.base ??= persisted;
  useEffect(() => {
    const seen = JSON.stringify(stored);
    if (store.deps.seen === seen) return;
    store.deps.seen = seen;
    store.deps.base = stored;
    setPersisted(stored);
  }, [JSON.stringify(stored)]);
  // Leaving with a name field focused unmounts it without a blur: send what is pending, as the checks editor does.
  useEffect(() => () => store.leave(), [store]);
  const focusRow = useRef<number | null>(null);
  const [dragOrder, setDragOrder] = useState<TaskStatusDefinition[] | null>(null);
  const [colorPicker, setColorPicker] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<{ status: TaskStatusDefinition; plan: ReturnType<typeof deletionPlan>; error: string | null; pending: boolean } | null>(null);
  const named = withDrafts(persisted, renames, [], project.workflowPolicy);
  const statuses = dragOrder ?? named;
  const drag = useRef<{
    id: string;
    initial: TaskStatusDefinition[];
    current: TaskStatusDefinition[];
    pointerId: number | null;
  } | null>(null);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const dragInstructions = useId();
  const fieldset = useRef<HTMLFieldSetElement>(null);
  useLayoutEffect(() => {
    if (draggedId)
      fieldset.current
        ?.querySelector<HTMLButtonElement>(
          `[data-status-id="${draggedId}"] button`,
        )
        ?.focus({ preventScroll: true });
  }, [draggedId, statuses]);
  const write = (change: (latest: TaskStatusDefinition[]) => TaskStatusDefinition[]) => writeThrough(store, change);
  /**
   * Deleting a status: with no cards in it and no workflow role pointing at it, it goes at once; otherwise the dialog asks
   * where the cards and the roles go, and one request carries the new list, the roles and the moves.
   */
  const requestDelete = async (status: TaskStatusDefinition) => {
    setError(null);
    try {
      const { counts } = await rpc.call("statusCardCounts", { projectId: project.id });
      const plan = deletionPlan(project, status.id, counts[status.id]);
      if (plan.cards === 0 && plan.roles.length === 0) void write((latest) => latest.filter((entry) => entry.id !== status.id));
      else setDeleting({ status, plan, error: null, pending: false });
    } catch (error) {
      setError(errorMessage(error));
    }
  };
  const confirmDelete = ({ statusMoves, roles }: StatusDeletion) => {
    if (!deleting) return;
    setDeleting({ ...deleting, pending: true });
    void store.exclusive("write", async () => {
      try {
        const base = store.deps.base;
        const result = await rpc.call("updateProject", {
          projectId: project.id,
          baseStatuses: base,
          statuses: taskStatusesSchema.parse(base.filter((entry) => entry.id !== deleting.status.id)),
          ...(Object.keys(roles).length ? { workflowPolicy: workflowPolicySchema.parse({ ...getWorkflowPolicy(project), ...roles }) } : {}),
          ...(statusMoves ? { statusMoves, authorName: "You" } : {}),
        });
        store.deps.base = result.project.statuses ?? DEFAULT_TASK_STATUSES;
        setPersisted(store.deps.base);
        setDeleting(null);
      } catch (error) {
        setDeleting((current) => current && { ...current, pending: false, error: errorMessage(error) });
        return false;
      }
    }, () => {});
  };
  const replace = (id: string, change: (status: TaskStatusDefinition) => TaskStatusDefinition) =>
    void write((latest) => latest.map((entry) => (entry.id === id ? change(entry) : entry)));
  const dropRename = (id: string) => store.edit(({ renames: { [id]: _dropped, ...rest }, additions }) => ({ renames: rest, additions }));
  const editAddition = (key: number, change: (row: { key: number; name: string }) => { key: number; name: string } | null) =>
    store.edit((current) => ({ ...current, additions: current.additions.flatMap((row) => (row.key === key ? change(row) ?? [] : [row])) }));
  const startDrag = (id: string, pointerId: number | null) => {
    drag.current = { id, initial: statuses, current: statuses, pointerId };
    setDraggedId(id);
  };
  const moveDrag = (target: number) => {
    const current = drag.current;
    if (!current || target < 0 || target >= current.current.length) return;
    const next = [...current.current];
    const index = next.findIndex((status) => status.id === current.id);
    if (index === target) return;
    next.splice(target, 0, next.splice(index, 1)[0]!);
    current.current = next;
    setDragOrder(next);
  };
  const finishDrag = (commit: boolean) => {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    setDraggedId(null);
    setDragOrder(null);
    const order = current.current.map((status) => status.id);
    const rank = (status: TaskStatusDefinition) => (order.includes(status.id) ? order.indexOf(status.id) : order.length);
    if (commit) void write((latest) => [...latest].sort((a, b) => rank(a) - rank(b)));
  };
  return (
    <div className="max-w-2xl space-y-2">
      <p className="flex items-center gap-1 text-xs text-muted-foreground">
        Names save when you leave the field.
        <InfoButton label="statuses">Any status can be deleted; its cards move to a status you choose. A new status is added with Enter or ✓, not when the field is left.</InfoButton>
      </p>
      <p id={dragInstructions} className="sr-only">
        Drag to reorder. With the keyboard, press Space to pick up, use arrow
        keys, then Space or Enter to save. Escape cancels.
      </p>
      <p className="sr-only" role="status">
        {draggedId
          ? `${statuses.find((status) => status.id === draggedId)?.name}, position ${statuses.findIndex((status) => status.id === draggedId) + 1} of ${statuses.length}`
          : ""}
      </p>
      <fieldset
        ref={fieldset}
        onPointerMove={(event) => {
          if (drag.current?.pointerId !== event.pointerId) return;
          const rows = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>(
              "[data-status-id]",
            ),
          );
          let target = 0;
          let distance = Infinity;
          rows.forEach((row, rowIndex) => {
            const rect = row.getBoundingClientRect();
            const nextDistance = Math.abs(
              event.clientY - (rect.top + rect.height / 2),
            );
            if (nextDistance < distance) {
              distance = nextDistance;
              target = rowIndex;
            }
          });
          moveDrag(target);
        }}
        onPointerUp={(event) => {
          if (drag.current?.pointerId === event.pointerId) finishDrag(true);
        }}
        onPointerCancel={() => finishDrag(false)}
        onLostPointerCapture={() => finishDrag(false)}
        className="w-96 min-w-0 max-w-full space-y-1.5"
      >
        {statuses.map((status, index) => (
          <div key={status.id} className="space-y-0.5">
          <div
            data-status-id={status.id}
            className={`flex items-center gap-1.5 rounded ${draggedId === status.id ? "bg-state-hover ring-1 ring-border" : ""}`}
          >
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7 shrink-0 touch-none cursor-grab active:cursor-grabbing"
              aria-label={`Move ${status.name}`}
              aria-describedby={dragInstructions}
              aria-pressed={draggedId === status.id}
              onPointerDown={(event) => {
                if (event.button !== 0 || drag.current) return;
                event.preventDefault();
                fieldset.current!.setPointerCapture(event.pointerId);
                startDrag(status.id, event.pointerId);
              }}
              onBlur={() => {
                if (drag.current?.pointerId === null) finishDrag(false);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  finishDrag(false);
                } else if (event.key === " " || event.key === "Enter") {
                  event.preventDefault();
                  if (drag.current) finishDrag(true);
                  else startDrag(status.id, null);
                } else if (
                  drag.current?.pointerId === null &&
                  (event.key === "ArrowUp" || event.key === "ArrowDown")
                ) {
                  event.preventDefault();
                  moveDrag(index + (event.key === "ArrowUp" ? -1 : 1));
                }
              }}
            >
              <svg aria-hidden="true" viewBox="0 0 12 16" className="size-3.5 fill-current text-muted-foreground">
                <circle cx="4" cy="3" r="1" />
                <circle cx="8" cy="3" r="1" />
                <circle cx="4" cy="8" r="1" />
                <circle cx="8" cy="8" r="1" />
                <circle cx="4" cy="13" r="1" />
                <circle cx="8" cy="13" r="1" />
              </svg>
            </Button>
            <Select
              value={status.icon ?? "default"}
              disabled={draggedId !== null}
              onValueChange={(value) => replace(status.id, ({ icon: _icon, ...definition }) =>
                value === "default" ? definition : { ...definition, icon: statusIconSchema.parse(value) })}
            >
              <SelectTrigger aria-label={`Icon for ${status.name}`} className="h-7 w-12 shrink-0 px-1.5">
                <SelectValue>
                  <StatusIcon status={status.id} icon={status.icon} color={status.color} />
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="default">
                  <span className="flex items-center gap-2"><StatusIcon status={status.id} color={status.color} />Default</span>
                </SelectItem>
                {STATUS_ICONS.map((icon) => (
                  <SelectItem key={icon.id} value={icon.id}>
                    <span className="flex items-center gap-2"><StatusIcon status={status.id} icon={icon.id} color={status.color} />{icon.name}</span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Popover open={colorPicker === status.id} onOpenChange={(open) => setColorPicker(open ? status.id : null)}>
              <PopoverTrigger asChild>
                <Button type="button" variant="outline" aria-label={`Color for ${status.name}`} className="h-7 w-12 shrink-0 gap-1 px-1.5" disabled={draggedId !== null}>
                  <StatusColorDot status={status.id} color={status.color} />
                  <Icon name="ChevronDown" className="size-3 opacity-50" />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-auto p-2" mobileTitle={`Color for ${status.name}`}>
                <div className="grid grid-cols-5 gap-1">
                  {COLOR_PALETTE.filter((color) => color.value !== "lightseagreen").map((color) => (
                    <button
                      key={color.label}
                      type="button"
                      aria-label={color.label}
                      title={color.label}
                      aria-pressed={status.color === color.value}
                      className={cn("flex size-8 items-center justify-center rounded-md hover:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", status.color === color.value && "ring-1 ring-ring")}
                      onClick={() => {
                        setColorPicker(null);
                        replace(status.id, (entry) => ({ ...entry, color: color.value }));
                      }}
                    >
                      <StatusColorDot status={status.id} color={color.value} />
                    </button>
                  ))}
                </div>
              </PopoverContent>
            </Popover>
            <Input
              aria-label={`Status name ${status.id}`}
              aria-invalid={renames[status.id] !== undefined && !renames[status.id]!.trim() ? true : undefined}
              className="h-7 min-w-0 flex-1 text-xs"
              value={status.name}
              onChange={(event) => { const name = event.target.value; store.edit((current) => ({ ...current, renames: { ...current.renames, [status.id]: name } })); }}
              onBlur={store.flush}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Enter") store.flush();
                if (event.key === "Escape") {
                  dropRename(status.id);
                  setError(null);
                }
              }}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label={`Remove ${status.name}`}
              disabled={persisted.length <= 1}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => void requestDelete(status)}
            >
              <Icon name="Trash2" className="size-3.5" />
            </Button>
          </div>
            {renames[status.id] !== undefined && !renames[status.id]!.trim() ? <p role="alert" className="ml-[142px] text-xs text-destructive">Enter a name; an empty name is not saved.</p> : null}
          </div>
        ))}
        {additions.map((addition) => (
          <div key={addition.key} className="space-y-0.5">
            <div className="flex items-center gap-1.5">
              <Input
                autoFocus={focusRow.current === addition.key}
                aria-label="New status name"
                placeholder="Status name"
                className="ml-[142px] h-7 min-w-0 flex-1 text-xs"
                value={addition.name}
                onChange={(event) => { const name = event.target.value; editAddition(addition.key, (row) => ({ ...row, name })); }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "Enter") void addRows(store, [addition.key]);
                  if (event.key === "Escape") editAddition(addition.key, () => null);
                }}
              />
              <Button type="button" variant="ghost" size="icon" className="size-7" aria-label="Add new status"
                disabled={!addition.name.trim()} onClick={() => void addRows(store, [addition.key])}>
                <Icon name="Check" className="size-3.5" />
              </Button>
              <Button type="button" variant="ghost" size="icon" className="size-7" aria-label="Cancel new status"
                onClick={() => editAddition(addition.key, () => null)}>
                <Icon name="Trash2" className="size-3.5" />
              </Button>
            </div>
            <p className="ml-[142px] text-xs text-muted-foreground">Not added</p>
          </div>
        ))}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 gap-1.5 px-2.5"
          disabled={statuses.length + additions.length >= 32}
          onClick={() => {
            const row = newAddition();
            focusRow.current = row.key;
            store.edit((current) => ({ ...current, additions: [...current.additions, row] }));
          }}
        >
          <Icon name="Plus" className="size-3.5" />
          Add status
        </Button>
      </fieldset>
      {deleting ? (
        <DeleteStatusDialog
          status={deleting.status}
          plan={deleting.plan}
          remaining={store.deps.base.filter((entry) => entry.id !== deleting.status.id)}
          pending={deleting.pending}
          error={deleting.error}
          onCancel={() => setDeleting(null)}
          onDelete={(deletion) => void confirmDelete(deletion)}
        />
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : saving || didSave ? (
        <p role="status" className="text-xs text-muted-foreground">
          {saving ? "Saving…" : "Statuses saved."}
        </p>
      ) : null}
    </div>
  );
}

/** What a write that did not save left behind: the error and Retry, shown whether or not the editor is open. */
function StatusFailures({ project }: { project: Project }) {
  const { failures } = useDraftStore(statusStore(project.id));
  return <>{Object.entries(failures).map(([key, failure]) => failure ? (
    <p key={key} role="alert" className="flex flex-wrap items-center gap-1 text-xs text-destructive">
      <span>{failure.error}</span>
      <Button size="sm" variant="ghost" className="h-7 px-2" onClick={failure.retry}>Retry</Button>
    </p>
  ) : null)}</>;
}

type SectionProps = { project: Project; onSaved: () => void; surfaceMode?: "owner" | "readonly" | "session" };
type ProjectChanges = {
  autoArchiveAfterDays?: z.infer<typeof autoArchiveAfterDaysSchema>;
  staleIdleMinutes?: z.infer<typeof staleIdleThresholdSchema>;
  statusNotifications?: z.infer<typeof statusNotificationsSchema>;
  archiveThreadsOnClose?: z.infer<typeof archiveSettingSchema>;
  checkReceipt?: Project["checkReceipt"];
  checkReadiness?: z.infer<typeof archiveSettingSchema>;
  doneRequiresReview?: z.infer<typeof archiveSettingSchema>;
  doneFromStatuses?: string[];
  archiveReviewerOnApproval?: z.infer<typeof archiveSettingSchema>;
  planFreeze?: Project["planFreeze"];
  overview?: Project["overview"];
  maxPlanIterations?: Project["maxPlanIterations"];
  ownerLanguage?: Project["ownerLanguage"];
  planning?: z.infer<typeof planningSchema>;
  planExemptionPolicy?: z.infer<typeof planExemptionPolicySchema>;
  requireRecapApproval?: z.infer<typeof archiveSettingSchema>;
};

/** Saves one project setting at a time; the card's save status shows the write and offers Retry when it fails. */
function useProjectUpdate(project: Project, onSaved: () => void) {
  const rpc = useTasksRpc();
  const { status, busy, track } = useSaveStatus();
  // `key` names the setting, so a failure stays until that setting saves, whatever the others do.
  const run = (key: string, action: () => Promise<unknown>) => track(async () => { await action(); onSaved(); }, undefined, key);
  const update = (changes: ProjectChanges) => run(Object.keys(changes).join(), () => rpc.call("updateProject", { projectId: project.id, ...changes }));
  return { busy, status, update, run, rpc };
}
type ProjectUpdate = ReturnType<typeof useProjectUpdate>;

/** The Statuses card: the Edit button (Done while editing) sits in its header, beside the title. */
function StatusesBlock({ project }: { project: Project }) {
  const store = statusStore(project.id);
  const { drafts } = useDraftStore(store);
  // Drafts the owner left behind (a name not saved, a status not added) reopen the editor.
  const [editing, setEditing] = useState(store.pending);
  const [asking, setAsking] = useState(false);
  const statuses: TaskStatusDefinition[] = project.statuses ?? DEFAULT_TASK_STATUSES;
  const unadded = drafts.additions.filter((row) => row.name.trim()).length;
  const closeEditor = () => {
    // A blank row or name holds nothing; whatever else is unsaved stays in the store.
    store.edit(({ renames, additions }) => ({ renames: Object.fromEntries(Object.entries(renames).filter(([, name]) => name.trim())), additions: additions.filter((row) => row.name.trim()) }));
    setAsking(false);
    setEditing(false);
  };
  const done = () => (unadded ? setAsking(true) : closeEditor());
  return (
    <SettingsCard title="Statuses" description="Task statuses with their order, icons and colors."
      actions={
        <Button size="sm" variant="outline" className="h-7 px-2.5" aria-expanded={editing}
          aria-label={editing ? "Done editing statuses" : "Edit statuses"} onClick={() => (editing ? done() : setEditing(true))}>
          {editing ? "Done" : "Edit"}
        </Button>
      }>
      {editing ? <ProjectStatuses project={project} /> : (
        <ol aria-label="Status order" className="flex flex-wrap items-center gap-x-1 gap-y-1.5 text-xs">
          {statuses.map((status, index) => (
            <li key={status.id} className="inline-flex items-center gap-1">
              {index ? <Icon name="ChevronRight" aria-hidden className="size-3 text-muted-foreground" /> : null}
              <span className="inline-flex h-6 items-center gap-1.5 rounded-md border border-border px-2">
                <StatusIcon status={status.id} projectId={project.id} icon={status.icon} color={status.color} />
                {status.name}
              </span>
            </li>
          ))}
        </ol>
      )}
      {editing && asking && unadded ? (
        <div role="group" aria-label="Statuses not added" className="flex flex-wrap items-center gap-2 text-xs">
          <span>{unadded === 1 ? "1 status not added" : `${unadded} statuses not added`}</span>
          <Button size="sm" className="h-7 px-2.5" onClick={() => void addRows(store).then((added) => { if (added) closeEditor(); })}>Add</Button>
          <Button size="sm" variant="ghost" className="h-7 px-2.5"
            onClick={() => { store.edit((current) => ({ ...current, additions: [] })); closeEditor(); }}>Discard</Button>
        </div>
      ) : null}
      <StatusFailures project={project} />
    </SettingsCard>
  );
}

/** What keeps a list from being saved as it stands, in one short line; null when the rows and the add row are fine. */
function listProblem(values: string[], draft: string, noun: string): string | null {
  const trimmed = values.map((value) => value.trim());
  if (trimmed.includes("")) return "Remove the empty row or enter a value";
  const repeated = trimmed.find((value, index) => trimmed.indexOf(value) !== index);
  if (repeated !== undefined) return `Duplicate ${noun}: ${repeated}`;
  return draft.trim() ? `Add or clear the new ${noun} first` : null;
}

/** Link hosts or wrappers: one row per value, × removes it, the add row takes Enter or ✓. Nothing is dropped except by ×. */
function ValueList({ label, noun, values, draft, problem, onValues, onDraft }: {
  label: string; noun: string; values: string[]; draft: string; problem: string | null; onValues: (values: string[]) => void; onDraft: (draft: string) => void;
}) {
  const [refusal, setRefusal] = useState<"empty" | "duplicate" | null>(null);
  const add = () => {
    const value = draft.trim();
    if (!value) return setRefusal("empty");
    if (values.some((entry) => entry.trim() === value)) return setRefusal("duplicate");
    onValues([...values, value]);
    onDraft("");
    setRefusal(null);
  };
  // The refusal is judged against the rows as they are now: once its cause is gone, the real reason shows.
  const note = refusal === "duplicate" && values.some((entry) => entry.trim() === draft.trim()) ? "Already in the list"
    : refusal === "empty" && !draft.trim() ? `Enter a ${noun} first` : problem;
  return (
    <div role="group" aria-label={label} className="space-y-1.5">
      <span className="block">{label}</span>
      {values.length ? (
        <ul className="space-y-1">
          {values.map((value, index) => (
            <li key={index} className="flex items-center gap-1.5">
              <Input aria-label={`${label} ${index + 1}`} className="h-7 min-w-0 flex-1 text-xs" value={value}
                onChange={(event) => onValues(values.map((entry, at) => (at === index ? event.target.value : entry)))} />
              <Button type="button" variant="ghost" size="icon" className="size-7" aria-label={`Remove ${value.trim() || "empty row"}`}
                onClick={() => onValues(values.filter((_, at) => at !== index))}>
                <Icon name="X" className="size-3.5" />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex items-center gap-1.5">
        <Input aria-label={`New ${noun}`} placeholder={`New ${noun}`} className="h-7 min-w-0 flex-1 text-xs" value={draft}
          onChange={(event) => { setRefusal(null); onDraft(event.target.value); }}
          onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); add(); } }} />
        <Button type="button" variant="ghost" size="icon" className="size-7" aria-label={`Add ${noun}`} disabled={!draft.trim()} onClick={add}>
          <Icon name="Check" className="size-3.5" />
        </Button>
      </div>
      {note ? <p className="text-xs text-muted-foreground" data-testid={`${noun}-list-note`}>{note}</p> : null}
    </div>
  );
}

function ReceiptBlock({ project, updater }: { project: Project; updater: ProjectUpdate }) {
  const saved = project.checkReceipt;
  const [enabled, setEnabled] = useState(Boolean(saved));
  const [validatorId, setValidator] = useState(saved?.validatorId ?? "");
  const [hint, setHint] = useState(saved?.hint ?? "");
  const [timeout, setTimeoutSeconds] = useState(String(saved?.timeoutSeconds ?? 60));
  const [pattern, setPattern] = useState(saved?.linkPathPattern ?? "");
  const [wrappers, setWrappers] = useState(saved?.linkWrappers ?? []);
  const [wrapperDraft, setWrapperDraft] = useState("");
  const [hosts, setHosts] = useState(saved?.linkHosts ?? []);
  const [hostDraft, setHostDraft] = useState("");
  const wrapperProblem = listProblem(wrappers, wrapperDraft, "wrapper");
  const hostProblem = listProblem(hosts, hostDraft, "host");
  return <div className="space-y-2">
    <SwitchRow label="Check receipt" checked={enabled} disabled={updater.busy}
      onChange={async on => {
        if (!on && saved && !(await updater.update({ checkReceipt: null }))) return;
        setEnabled(on);
      }}
      hint="Agent checks and reopens need a receipt this command accepts."
      details="When on, an agent's check or reopen needs a receipt that this command accepts. Work Board runs the command on this machine without a shell. Your own actions are never blocked." />
    {enabled && <fieldset disabled={updater.busy} className="grid gap-2 text-sm">
      <p className="flex items-center gap-1 text-xs text-muted-foreground">Register the validator on the primary host.
        <InfoButton label="registering a validator">Register the program and its working directory in <code>~/.bb/work-board-receipt-validators.json</code> on the primary host. Work Board reads this file on each validation. Keep it and its dependencies outside agent-edited files. The validator may inspect the caller worktree as data only.</InfoButton></p>
      <label>Registered validator ID<Input value={validatorId} onChange={e => setValidator(e.target.value)} /></label>
      <label>Receipt timeout (seconds)<Input type="number" min={5} max={300} value={timeout} onChange={e => setTimeoutSeconds(e.target.value)} /></label>
      <label>Receipt production hint<Input value={hint} onChange={e => setHint(e.target.value)} /></label>
      <label>Link path pattern<Input value={pattern} onChange={e => setPattern(e.target.value)} /></label>
      <ValueList label="Link wrappers" noun="wrapper" values={wrappers} draft={wrapperDraft} problem={wrapperProblem} onValues={setWrappers} onDraft={setWrapperDraft} />
      <ValueList label="Link hosts" noun="host" values={hosts} draft={hostDraft} problem={hostProblem} onValues={setHosts} onDraft={setHostDraft} />
      {/* The same rows are sent, so a pending or invalid value is never left out or written by accident. */}
      <Button size="sm" disabled={!validatorId || !hint || Boolean(wrapperProblem || hostProblem)} onClick={() => void updater.update({ checkReceipt: {
        validatorId, hint, timeoutSeconds: Number(timeout), ...(pattern ? { linkPathPattern: pattern } : {}),
        ...(wrappers.length ? { linkWrappers: wrappers.map(value => value.trim()) } : {}),
        ...(hosts.length ? { linkHosts: hosts.map(value => value.trim()) } : {}),
      } })}>Save check receipt</Button>
    </fieldset>}
  </div>;
}

/** The Done-after-review hint with the project's real status names. */
function doneAfterReviewHint(project: Project): string {
  const statuses: TaskStatusDefinition[] = project.statuses ?? DEFAULT_TASK_STATUSES;
  const names = statuses.filter((status) => project.doneFromStatuses?.includes(status.id)).map((status) => status.name);
  const from = names.length ? (names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : names[0]) : "any status";
  const work = effectiveInProgressStatus(project);
  const since = work ? `an approving review recorded since it last entered ${statusLabel(work, statuses)}` : "an approving review from another session";
  return `An agent can move a card to Done only from ${from}, and only after another session records an approving review or passing QA for each PR the card delivers, at its final head; a card without a PR needs ${since}. Your own moves are never blocked.`;
}

/** The statuses an agent may move a card to Done from: chips with × and an add select, as for the plan-gated statuses. */
function DoneFromPicker({ project, updater }: { project: Project; updater: ProjectUpdate }) {
  const { busy, update } = updater;
  const statuses: TaskStatusDefinition[] = project.statuses ?? DEFAULT_TASK_STATUSES;
  const chosen = project.doneFromStatuses ?? [];
  const chips = statuses.filter((status) => chosen.includes(status.id));
  const options = statuses.filter((status) => !isClosedStatus(project, status.id) && !chosen.includes(status.id));
  return (
    <div className="space-y-1.5 pt-1" data-testid="done-from-statuses">
      <h5 className="text-sm font-medium">Done only from</h5>
      <div className="flex flex-wrap items-center gap-1.5">
        {chips.map((status) => (
          <span key={status.id} className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border pl-2 pr-1 text-xs">
            <StatusIcon status={status.id} projectId={project.id} icon={status.icon} color={status.color} />
            {status.name}
            <Button type="button" variant="ghost" size="icon" className="size-5" disabled={busy} aria-label={`Remove ${status.name}`}
              onClick={() => void update({ doneFromStatuses: chosen.filter((id) => id !== status.id) })}>
              <Icon name="X" className="size-3" />
            </Button>
          </span>
        ))}
        {options.length ? (
          <Select value="" disabled={busy} onValueChange={(id) => void update({ doneFromStatuses: [...chosen, id] })}>
            <SelectTrigger aria-label="Add status" className="h-7 w-auto gap-1 text-xs"><SelectValue placeholder="+ Add status" /></SelectTrigger>
            <SelectContent>
              {options.map((status) => <SelectItem key={status.id} value={status.id}>{status.name}</SelectItem>)}
            </SelectContent>
          </Select>
        ) : null}
        {chips.length ? null : <span className="text-xs text-muted-foreground" data-testid="done-from-any">Any status</span>}
      </div>
    </div>
  );
}

function PlanningBlock({ project, updater }: { project: Project; updater: ProjectUpdate }) {
  const { busy, update, run, rpc } = updater;
  const statuses: TaskStatusDefinition[] = project.statuses ?? DEFAULT_TASK_STATUSES;
  // The canceled status can never be plan-gated, so it is never offered.
  const canceledId = resolveRoles(project).canceled;
  const marked = statuses.filter((status) => status.requiresApprovedPlan === true && status.id !== canceledId);
  const unmarked = statuses.filter((status) => status.requiresApprovedPlan !== true);
  const setFlag = (id: string, on: boolean) => void run(`plan:${id}`, () => writeStatuses(rpc, project.id, statuses,
    (latest) => latest.map((status) => (status.id === id ? { ...status, requiresApprovedPlan: on } : status))));
  const planning = project.planning ?? "off";
  return (
    <div className="space-y-3">
      <SelectRow label="Mode" value={planning} disabled={busy} onChange={(value) => void update({ planning: value })}
        options={[["off", "Off"], ["optional", "Optional"], ["required", "Required"]]}
        hint="Whether tasks use plans and their review."
        details={<>
          <p>Off hides plans for this project (existing plans are kept). Optional turns on plans and their review. Required keeps a task out of the statuses below until its plan is approved; epics are exempt.</p>
          <p>Only you change the planning mode and the statuses that need an approved plan; agents cannot.</p>
        </>} />
      {planning === "required" ? (
        <div className="space-y-2" data-testid="plan-gated-statuses">
          <h5 className="text-sm font-medium">Statuses that need an approved plan</h5>
          <div className="flex flex-wrap items-center gap-1.5">
            {marked.map((status) => (
              <span key={status.id} className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border pl-2 pr-1 text-xs">
                <StatusIcon status={status.id} projectId={project.id} icon={status.icon} color={status.color} />
                {status.name}
                <Button type="button" variant="ghost" size="icon" className="size-5" disabled={busy} aria-label={`Remove ${status.name}`} onClick={() => setFlag(status.id, false)}>
                  <Icon name="X" className="size-3" />
                </Button>
              </span>
            ))}
            {unmarked.some((status) => status.id !== canceledId) ? (
              <Select value="" disabled={busy} onValueChange={(id) => setFlag(id, true)}>
                <SelectTrigger aria-label="Add status" className="h-7 w-auto gap-1 text-xs"><SelectValue placeholder="+ Add status" /></SelectTrigger>
                <SelectContent>
                  {unmarked.filter((status) => status.id !== canceledId).map((status) => (
                    <SelectItem key={status.id} value={status.id}>{status.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground" data-testid="plan-free-statuses">
            Without an approved plan a task stays in: {unmarked.map((status) => status.name).join(", ")}
          </p>
        </div>
      ) : null}
      <SelectRow label="Owner card text language" value={project.ownerLanguage ?? "en"} disabled={busy}
        options={[["en", "English"], ["ru", "Русский"]] as const}
        onChange={(ownerLanguage) => void update({ ownerLanguage })}
        hint="Language for Work Board’s generated questions and decisions on cards." />
      {planning !== "off" ? (
        <>
          <SwitchRow label="Plan freeze" checked={project.planFreeze === "on"} disabled={busy}
            onChange={(on) => void update({ planFreeze: on ? "on" : "off" })}
            hint="Agents label edits to approved plans." />
          {project.planFreeze === "on" ? (
            <LimitInputRow key={`${project.id}:${project.maxPlanIterations}`} label="Max plan iterations"
              hint="Saved versions count from the first version." placeholder="No limit" max={100}
              value={project.maxPlanIterations ?? null} busy={busy} save={(maxPlanIterations) => update({ maxPlanIterations })} />
          ) : null}
          <SwitchRow label="Overview" checked={project.overview === "on"} disabled={busy}
            onChange={(on) => void update({ overview: on ? "on" : "off" })}
            hint="After plan approval, the lead writes an Overview for you to read." />
        </>
      ) : null}
      {planning !== "off" && project.overview === "on" ? (
        <SwitchRow label="Work waits for my Approve on the Overview" checked={project.requireRecapApproval === "on"} disabled={busy}
          onChange={(on) => void update({ requireRecapApproval: on ? "on" : "off" })}
          hint="Executor, designer and QA starts wait until you press Approve on the current Overview."
          details={<>
            <p>With this on, a card with an approved plan starts executor, designer and QA sessions only after you press Approve on its current Overview. Planning, review and scout sessions are not held, so they can prepare the Overview.</p>
            <p>A scope change or an edit without Plan freeze needs a new Overview and a new Approve. A frozen-plan defect fix keeps your Approve. The wait has no expiry. Cards on the plan exemption fast path are not held. Off by default; only you change it.</p>
          </>} />
      ) : null}
      {planning === "required" ? (
        <SelectRow label="Plan exemption" value={project.planExemptionPolicy ?? "off"} disabled={busy} onChange={(value) => void update({ planExemptionPolicy: value })}
          options={[["off", "Nobody"], ["manager", "Manager"], ["lead_or_manager", "Lead or manager"]]}
          hint="Who may let a card without a plan start work."
          details={<>
            <p>A card with an exemption can enter any open status requiring an approved plan without one; closed statuses are excluded, and Done still needs an approving review or passing QA. The first plan saved on the card ends its exemption.</p>
            <p>The manager (or the card's active lead) records it with a reason, and it shows on the card and in its history. Nobody keeps every card on the plan requirement. Only you change this setting.</p>
          </>} />
      ) : null}
      {planning !== "off" ? (
        <SwitchRow label="Archive the plan reviewer after approval" checked={(project.archiveReviewerOnApproval ?? "on") === "on"} disabled={busy}
          onChange={(on) => void update({ archiveReviewerOnApproval: on ? "on" : "off" })}
          hint="Archive a dedicated plan reviewer thread after approval."
          details="A reviewer thread submitted with --dedicated-reviewer is archived after it approves a plan. A reused thread is never archived." />
      ) : null}
    </div>
  );
}

/** What an agent records before it asks for a check and what it needs before Done. */
function ReviewBlock({ project, updater }: { project: Project; updater: ProjectUpdate }) {
  const { busy, update } = updater;
  return (
    <div className="space-y-3">
      <SwitchRow label="Check readiness" checked={project.checkReadiness === "on"} disabled={busy}
        onChange={(on) => void update({ checkReadiness: on ? "on" : "off" })}
        hint="Agents record a smoke test before asking you to check."
        details="Before an agent asks you to check something, it records a quick smoke test of what it sends." />
      <ReceiptBlock key={project.id + JSON.stringify(project.checkReceipt)} project={project} updater={updater} />
      <SwitchRow label="Done after review" checked={project.doneRequiresReview === "on"} disabled={busy}
        onChange={(on) => void update({ doneRequiresReview: on ? "on" : "off" })}
        hint="Agents move a card to Done only after review."
        details={doneAfterReviewHint(project)}>
        {project.doneRequiresReview === "on" ? <DoneFromPicker project={project} updater={updater} /> : null}
      </SwitchRow>
    </div>
  );
}

function ArchivingSection({ project, onSaved }: SectionProps) {
  const { busy, status, update } = useProjectUpdate(project, onSaved);
  return (
    <SettingsCard title="Archiving" description="When completed tasks and the threads of closed tasks are archived." save={status}>
      <SelectRow label="Archive completed tasks after" value={project.autoArchiveAfterDays ?? "off"} disabled={busy}
        onChange={(value) => void update({ autoArchiveAfterDays: value })}
        options={[["off", "Off"], ["3", "3 days"], ["7", "7 days"], ["14", "14 days"], ["30", "30 days"]]}
        hint="Checked hourly; any task activity restarts the interval."
        details="Checks hourly for this project. Task, comment, attachment or question activity restarts the interval. Unfinished children, unanswered questions and working agents prevent archival." />
      <SwitchRow label="Archive threads of closed tasks" checked={(project.archiveThreadsOnClose ?? "on") === "on"} disabled={busy}
        onChange={(on) => void update({ archiveThreadsOnClose: on ? "on" : "off" })}
        hint="Archives the sessions Work Board created for closed tasks."
        details="When a task goes to Done or Canceled, the sessions Work Board created for it are archived once they are idle. Sessions made outside Work Board, or linked to another open task, are kept." />
    </SettingsCard>
  );
}

function ActivitySection({ project, onSaved }: SectionProps) {
  const { busy, status, update } = useProjectUpdate(project, onSaved);
  return (
    <SettingsCard title="Activity and notifications" description="Idle-thread markers and your notifications for this project." save={status}>
      <SelectRow label="Flag idle threads after" value={project.staleIdleMinutes ?? "45"} disabled={busy}
        onChange={(value) => void update({ staleIdleMinutes: value })}
        options={[["off", "Off"], ["30", "30 minutes"], ["45", "45 minutes"], ["60", "60 minutes"], ["120", "2 hours"]]}
        hint="Amber marker on idle attached threads; nothing is sent."
        details="Display an amber marker for idle attached threads in this project. No messages are sent to the thread." />
      <SelectRow label="Notify me of status changes" value={project.statusNotifications ?? "off"} disabled={busy}
        onChange={(value) => void update({ statusNotifications: value })}
        options={[["off", "Off"], ["all", "All status changes"], ["done", "Done only"]]}
        hint="Uses the channels enabled in BB Push notifications."
        details="Applies only to this project and uses the enabled channels in BB Push notifications. Status changes you make yourself in the board are not notified." />
    </SettingsCard>
  );
}

function PlanningSection({ project, onSaved }: SectionProps) {
  const updater = useProjectUpdate(project, onSaved);
  return (
    <SettingsCard title="Planning" description="Whether tasks use plans, and which statuses need an approved one." save={updater.status}>
      <PlanningBlock project={project} updater={updater} />
    </SettingsCard>
  );
}

function ReviewSection({ project, onSaved }: SectionProps) {
  const updater = useProjectUpdate(project, onSaved);
  return (
    <SettingsCard title="Checks and review" description="What agents record before a check and need before Done." save={updater.status}>
      <ReviewBlock project={project} updater={updater} />
    </SettingsCard>
  );
}

function NotificationsSection({ project }: SectionProps) {
  const save = useSaveStatus();
  const rows = [
    ["notifyReadyReports", "READY reports", "Off: the parent will not receive the ready handoff."],
    ["notifyQuestionReports", "QUESTION reports", "Off: the parent will not receive the question."],
    ["notifyBlockerReports", "BLOCKER reports", "Off: the parent will not receive the blocker or request for help."],
  ] as const;
  return <SettingsCard title="Notifications" description="Reports sent to session chats." details="Eligible reviewer verdicts steer only when their report is enabled." save={save.status}>
    <div className="space-y-4">{rows.map(([key, label, hint]) => <NotificationRow key={key} projectId={project.id} settingKey={key} label={label} hint={hint} save={save} />)}</div>
  </SettingsCard>;
}

function NotificationRow({ projectId, settingKey, label, hint, save }: { projectId: string; settingKey: "notifyReadyReports" | "notifyQuestionReports" | "notifyBlockerReports"; label: string; hint: string; save: ReturnType<typeof useSaveStatus> }) {
  const rpc = useTasksRpc();
  const query = useTasksQuery(client => client.call("config.get", { projectId, key: settingKey }), ["projects:changed"], [projectId, settingKey]);
  const value = query.data?.values[settingKey];
  return <><SwitchRow label={label} hint={hint} checked={value === "on"} disabled={value === undefined} onChange={checked => {
    void save.track(async () => { try { await rpc.call("config.set", { projectId, key: settingKey, value: checked ? "on" : "off" }); } finally { await query.refresh(); } }, undefined, settingKey);
  }} />{query.error && <p role="alert">{query.error}</p>}</>;
}

export function DodSection({ project, onSaved, surfaceMode = "readonly" }: SectionProps) {
  const query = useTasksQuery(client => client.call("config.get", { projectId: project.id, key: "dodEnabled" }), ["projects:changed"], [project.id]);
  const { busy, status, run, rpc } = useProjectUpdate(project, onSaved);
  const value = query.data?.projectId === project.id ? query.data.values.dodEnabled : undefined;
  return <SettingsCard title="Definition of done" description="Require a checklist for new tasks." save={status}>
    {surfaceMode === "owner" ? <SwitchRow label="Require Definition of done" hint="New tasks need one to ten items." checked={value === "on"} disabled={busy || (value !== "on" && value !== "off")} onChange={enabled => { if (surfaceMode !== "owner") return; void run("dodEnabled", async () => {
      try { await rpc.call("updateProject", { projectId: project.id, dodEnabled: enabled ? "on" : "off" }); }
      finally { await query.refresh(); }
    }); }} /> : <p>Require Definition of done: {value === "on" ? "On" : value === "off" ? "Off" : "Loading…"}</p>}
    {surfaceMode === "session" && <p>Managers can use <code>work_board_authorize_dod</code> with kind <code>setting</code>, then <code>bb work-board dod setting</code> with the authorization.</p>}
    {query.error && <p role="alert">{query.error}</p>}
  </SettingsCard>;
}

/** The project sections in page order. Add a section by adding one entry; it receives the selected project. */
const PROJECT_SECTIONS: { id: string; Section: ComponentType<SectionProps> }[] = [
  { id: "statuses", Section: ({ project }) => <StatusesBlock project={project} /> },
  { id: "planning", Section: PlanningSection },
  { id: "dod", Section: DodSection },
  { id: "review", Section: ReviewSection },
  { id: "checks", Section: ({ project }) => <ChecksSettings projectId={project.id} /> },
  { id: "git", Section: ({ project }) => <GitSyncSettings projectId={project.id} /> },
  { id: "manager", Section: ({ project }) => <AttentionSettings projectId={project.id} /> },
  { id: "notifications", Section: NotificationsSection },
  { id: "session-roles", Section: ({ project, onSaved }) => <SessionRolesSettings projectId={project.id} instructions={project.sessionRoleInstructions ?? ""} onSaved={onSaved} /> },
  { id: "staffing", Section: ({ project, onSaved }) => <StaffingSettings projectId={project.id} onSaved={onSaved} /> },
  { id: "active-cards", Section: ({ project }) => <ActiveLimitSettings projectId={project.id} /> },
  { id: "archiving", Section: ArchivingSection },
  { id: "activity", Section: ActivitySection },
];

function TasksSettingsContent({ surfaceMode }: { surfaceMode: "owner" | "readonly" | "session" }) {
  const navigate = useBbNavigate();
  const projects = useProjects();
  const root = useRef<HTMLDivElement>(null);
  useHideNativeSettings(root);
  const general = useId();
  const projectHeading = useId();
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [projectId, setProjectId] = useState("");
  const project = projects.data?.find((entry) => entry.id === projectId) ?? projects.data?.[0];
  return (
    <div ref={root} {...{ [SETTINGS_MARKER]: "" }} className="space-y-8">
      <section aria-labelledby={general} className="space-y-3">
        <h2 id={general} className="text-base font-semibold">General</h2>
        <GeneralSettings />
      </section>
      <section aria-labelledby={projectHeading} className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id={projectHeading} className="mr-1 text-base font-semibold">Project</h2>
          {project ? <Select value={project.id} onValueChange={setProjectId}>
            <SelectTrigger aria-label="Settings project" className="h-8 w-56"><SelectValue /></SelectTrigger>
            <SelectContent>{projects.data?.map((entry) => (
              <SelectItem key={entry.id} value={entry.id}>{entry.name}</SelectItem>
            ))}</SelectContent>
          </Select> : null}
          <Button size="sm" variant="outline" className="h-8 px-2.5" onClick={() => setNewProjectOpen(true)}>
            <Icon name="Plus" className="size-3.5" />New project
          </Button>
          <Button size="sm" variant="outline" className="h-8 px-2.5"
            onClick={() => navigate.toPluginPanel("work-board", { subPath: "manage" })}>Manage labels and presets</Button>
        </div>
        {projects.error ? <div role="alert" className="text-xs text-destructive">
          {projects.error}<Button size="sm" variant="ghost" onClick={projects.refresh}>Retry</Button>
        </div> : null}
        {newProjectOpen ? <NewProjectDialog open onOpenChange={setNewProjectOpen}
          onCreated={(created) => { setProjectId(created.id); projects.refresh(); }} /> : null}
        {project ? (
          <div data-testid="project-settings" className="space-y-4">
            {/* shortcut: a section remounts on a project switch, so a save that fails after the switch loses its draft and
                Retry; local RPCs settle in milliseconds. Keep the section mounted if saves ever become slow. */}
            {PROJECT_SECTIONS.map(({ id, Section }) => (
              <Section key={`${id}:${project.id}`} project={project} onSaved={projects.refresh} surfaceMode={surfaceMode} />
            ))}
          </div>
        ) : !projects.error ? <p className="text-xs text-muted-foreground">
          {projects.data ? "Create a project to configure its workflow." : "Loading projects…"}
        </p> : null}
      </section>
      <div className="flex flex-wrap gap-2 border-t border-border pt-4">
        <Button size="sm" className="h-7 px-2.5" variant="outline"
          onClick={() => navigate.toPluginPanel("work-board", project ? { subPath: project.id } : undefined)}>Open Work Board</Button>
      </div>
    </div>
  );
}

export function TasksSettings({ surfaceMode = "readonly" }: { surfaceMode?: "owner" | "readonly" | "session" } = {}) {
  return (
    <TasksRefreshProvider>
      <TasksSettingsContent surfaceMode={surfaceMode} />
    </TasksRefreshProvider>
  );
}
