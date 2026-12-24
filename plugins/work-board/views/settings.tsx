import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { GitSyncSettings } from "./git-sync-settings";
import { GeneralSettings } from "./general-settings";
import { InfoButton, SelectRow, SettingsCard, SwitchRow, useSaveStatus } from "./settings-card";
import { SETTINGS_MARKER, useHideNativeSettings } from "./native-settings";
import { AttentionSettings } from "./attention-settings";
import { ActiveLimitSettings } from "../components/active-limit";
import { LimitInputRow } from "../components/limit-input-row";
import { SessionRolesSettings } from "./session-roles-settings";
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
import { Textarea } from "@/components/ui/textarea";
import { Icon } from "@/components/ui/icon";
import { COLOR_PALETTE, paletteColor } from "../shared/colors.js";
import { StatusIcon, StatusColorDot, StatusGlyph } from "../components/status-icon.js";
import { useProjects, useTasksQuery, useTasksRpc } from "../shell/data.js";
import {
  DEFAULT_TASK_STATUSES,
  STALE_STATUSES,
  statusLabel,
  STATUS_ICONS,
  reportDefaultIcon,
  statusIconSchema,
  taskStatusesSchema,
  type TaskStatusDefinition,
} from "../shared/statuses.js";
import type { Project } from "../shared/contract.js";
import { errorMessage } from "../shared/errors.js";
import type { archiveSettingSchema, autoArchiveAfterDaysSchema, planExemptionPolicySchema, planningSchema } from "../shared/project-settings";
import type { z } from "zod";
import { NewProjectDialog } from "./manage/new-project-dialog.js";
import { DeleteStatusDialog, type StatusDeletion } from "./status-delete-dialog.js";
import { addRows, newAddition, statusStore, withDrafts, writeThrough, writeStatuses } from "./status-drafts.js";
import { useDraftStore } from "./settings-drafts.js";
import { deletionPlan } from "../shared/status-delete.js";
import { resolveRoles } from "../shared/status-roles.js";
import { getWorkflowPolicy, workflowPolicySchema } from "../shared/workflow-policy.js";
import { assertNoSecrets } from "../shared/secret-guard";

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
  archiveThreadsOnClose?: z.infer<typeof archiveSettingSchema>;
  archiveReviewerOnApproval?: z.infer<typeof archiveSettingSchema>;
  planFreeze?: Project["planFreeze"];
  maxPlanIterations?: Project["maxPlanIterations"];
  ownerLanguage?: Project["ownerLanguage"];
  planning?: z.infer<typeof planningSchema>;
  planExemptionPolicy?: z.infer<typeof planExemptionPolicySchema>;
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
          <p>You or the project manager, with a one-use authorization, change the planning mode and the statuses that need an approved plan; other agents cannot.</p>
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
              hint="Saved versions count from the first version. No limit disables the planning pipeline." placeholder="No limit" max={100}
              value={project.maxPlanIterations ?? null} busy={busy} save={(maxPlanIterations) => update({ maxPlanIterations })} />
          ) : null}
        </>
      ) : null}
      {planning === "required" ? (
        <SelectRow label="Plan exemption" value={project.planExemptionPolicy ?? "off"} disabled={busy} onChange={(value) => void update({ planExemptionPolicy: value })}
          options={[["off", "Nobody"], ["manager", "Manager"], ["lead_or_manager", "Lead or manager"]]}
          hint="Who may let a card without a plan start work."
          details={<>
            <p>A card with an exemption can enter any open status requiring an approved plan without one; closed statuses are excluded. The first plan saved on the card ends its exemption.</p>
            <p>The manager (or the card's active lead) records it with a reason, and it shows on the card and in its history. Nobody keeps every card on the plan requirement. You or the project manager change this setting.</p>
          </>} />
      ) : null}
      {planning !== "off" ? (
        <SwitchRow label="Archive finished review and check sessions" checked={(project.archiveReviewerOnApproval ?? "on") === "on"} disabled={busy}
          onChange={(on) => void update({ archiveReviewerOnApproval: on ? "on" : "off" })}
          hint="Plan reviewers after approval. Code reviewers and checkers after 30 minutes idle."
          details="Work Board keeps sessions that are pinned, have queued input, have unarchived child sessions, have unsaved worktree changes, or are still attached to other open work. It also keeps sessions when it cannot verify these checks." />
      ) : null}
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
        hint="Archives the eligible idle sessions linked to closed tasks."
        details="When a task goes to Done or Canceled, each eligible session linked to it is archived once it is idle, whoever started it. Some are kept, such as one linked to another open task or one with a live child thread that is not linked; the task's activity says why." />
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

function NotificationsSection({ project }: SectionProps) {
  const rpc = useTasksRpc();
  const save = useSaveStatus();
  const typesQuery = useTasksQuery(client => client.call("listReportTypes", { projectId: project.id }), ["projects:changed"], [project.id]);
  const [dialog, setDialog] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [when, setWhen] = useState("");
  const [action, setAction] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setDialog(null); setName(""); setWhen(""); setAction(""); setError(null); }, [project.id]);
  const typesValue = typesQuery.data?.projectId === project.id ? typesQuery.data.types : undefined;
  const types = Array.isArray(typesValue) ? typesValue : [];
  const write = async (key: string, value: unknown, refresh?: () => Promise<unknown>, onError?: (error: unknown) => void) => {
    const action = async () => {
      try { await rpc.call("config.set", { projectId: project.id, key, value }); }
      finally { await Promise.all([typesQuery.refresh(), ...(refresh ? [refresh()] : [])]); }
    };
    if (!onError) return save.track(action, undefined, key);
    try { await action(); return true; } catch (failure) { onError(failure); return false; }
  };
  const dialogError = (failure: unknown) => setError(errorMessage(failure));
  const create = async () => {
    const kind = name.toLowerCase();
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(kind)) { setError("Use 1–40 letters, digits or hyphens, beginning with a letter."); return; }
    if (kind === "incident") { setError("INCIDENT is reserved for incidents."); return; }
    if (!Array.isArray(typesValue)) { setError("Report types are still loading."); return; }
    if (types.some(t => t.kind === kind)) { setError("This type already exists."); return; }
    if (!when.trim() || when.replace(/\r\n?/g, "\n").trim().length > 500 || action.replace(/\r\n?/g, "\n").trim().length > 500) { setError("When to send is required; guidance is limited to 500 characters."); return; }
    try { assertNoSecrets(when, "report guidance"); assertNoSecrets(action, "report guidance"); } catch (failure) { setError(errorMessage(failure)); return; }
    setError(null);
    if (!await write(`reportWhen.${kind}`, when, undefined, dialogError)) return;
    if (action.trim() && !await write(`reportAction.${kind}`, action, undefined, dialogError)) {
      const a = await write(`reportWhen.${kind}`, null, undefined, dialogError);
      const b = await write(`reportAction.${kind}`, null, undefined, dialogError);
      if (!a || !b) setError("Creation failed and staged guidance could not be cleared.");
      return;
    }
    if (await write(`reportTypes.${kind}`, "lead", undefined, dialogError)) { setDialog(null); setName(""); setWhen(""); setAction(""); setError(null); }
    else {
      const a = await write(`reportWhen.${kind}`, null, undefined, dialogError);
      const b = !action.trim() || await write(`reportAction.${kind}`, null, undefined, dialogError);
      if (!a || !b) setError("Creation failed and staged guidance could not be cleared.");
    }
  };
  return <SettingsCard title="Notifications" description="Report recipients and delivery. Up: leads report to manager, others to lead." save={save.status}>
    <div className="@container">{types.map(type => <ReportTypeRow key={type.kind} projectId={project.id} kind={type.kind} guidance={type} write={write} onRemove={() => { setError(null); setDialog(type.kind); }} />)}</div>
    <Button size="sm" variant="outline" disabled={!Array.isArray(typesValue)} onClick={() => { setName(""); setWhen(""); setAction(""); setError(null); setDialog("__create__"); }}>Add type</Button>
    {typesQuery.error && <p role="alert">{typesQuery.error}</p>}
    <Dialog open={dialog !== null} onOpenChange={open => { if (!open) setDialog(null); }}>
      <DialogContent><DialogHeader><DialogTitle>{dialog === "__create__" ? "Add report type" : "Remove report type"}</DialogTitle><DialogDescription>{dialog === "__create__" ? "Choose a unique identifier." : `Remove ${dialog?.toUpperCase()}? Historical card states remain unchanged.`}</DialogDescription></DialogHeader>
        {dialog === "__create__" && <><label>Report type<Input value={name} onChange={event => setName(event.target.value)} /></label><label>When to send<Textarea value={when} onChange={event => setWhen(event.target.value)} onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void create(); } }} /></label><label>What to do (optional)<Textarea value={action} onChange={event => setAction(event.target.value)} onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void create(); } }} /></label></>}
        {error && <p role="alert">{error}</p>}
        <DialogFooter><Button variant="ghost" onClick={() => setDialog(null)}>Cancel</Button><Button onClick={() => { if (dialog === "__create__") void create(); else if (dialog) { setError(null); void write(`reportTypes.${dialog}`, null, undefined, dialogError).then(ok => { if (ok) setDialog(null); }); } }}>{dialog === "__create__" ? "Create" : "Remove"}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </SettingsCard>;
}
function HiddenReportIcon() {
  return <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden className="size-3.5 shrink-0"><path d="M2 8s2-4 6-4 6 4 6 4-2 4-6 4-6-4-6-4zm1 5L13 3" /></svg>;
}
function ReportTypeRow({ projectId, kind, guidance, write, onRemove }: { projectId: string; kind: string; guidance: {when: string | null; action: string | null; icon: import("../shared/statuses").StatusIconName | "hidden" | null; color: import("../shared/statuses").StatusColor | null; effectiveIcon: import("../shared/statuses").StatusIconName; effectiveColor: import("../shared/statuses").StatusColor; visible: boolean}; write: (key: string, value: unknown, refresh?: () => Promise<unknown>, onError?: (error: unknown) => void) => Promise<boolean>; onRemove: () => void }) {
  const key = `reportTypes.${kind}`, modeKey = `reportDeliveryModes.${kind}`;
  const query = useTasksQuery(client => client.call("config.get", { projectId, key }), ["projects:changed"], [projectId, key]);
  const modeQuery = useTasksQuery(client => client.call("config.get", { projectId, key: modeKey }), ["projects:changed"], [projectId, modeKey]);
  const value = query.data?.projectId === projectId ? query.data.values[key] : undefined;
  const mode = modeQuery.data?.projectId === projectId ? modeQuery.data.values[modeKey] : undefined;
  const label = kind.toUpperCase();
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState<Partial<Record<string, boolean>>>({});
  const panel = useId();
  // A row with an unsaved field stays open until the field saves or is reverted.
  const stuck = Object.values(failed).some(Boolean);
  const expanded = open || stuck;
  const defaultHidden = value !== "manager" && value !== "both" && value !== "up";
  const hiddenReason = guidance.visible ? null : guidance.icon === "hidden" ? "Hidden on cards" : "Hidden by default";
  const defaultIcon = reportDefaultIcon(kind);
  const fieldError = (field: string, error: boolean) => { setFailed(current => ({ ...current, [field]: error })); if (error) setOpen(true); };
  return <div className="border-t border-border py-2.5">
    <div className="flex flex-wrap items-start gap-2 @[34rem]:items-center @[34rem]:gap-3">
      <div className="flex min-w-0 flex-1 items-start gap-1.5 basis-full @[34rem]:basis-0">
        <Popover>
          <PopoverTrigger asChild><Button type="button" variant="outline" size="icon" className={cn("size-8 shrink-0", hiddenReason && "text-muted-foreground")} aria-label={`Appearance for ${label}`}>
            {hiddenReason ? <HiddenReportIcon /> : <StatusGlyph glyph={guidance.effectiveIcon} style={{color: paletteColor(guidance.effectiveColor)}} />}
          </Button></PopoverTrigger>
          <PopoverContent align="start" className="w-[276px] space-y-2.5 p-2.5" mobileTitle={`Appearance for ${label}`}>
            <div className="text-sm font-medium">Icon</div>
            <div className="max-h-[140px] overflow-y-auto" role="group" aria-label={`${label} icon`}>
              {([{ id: "default", name: "Default" }, { id: "hidden", name: "Do not show on cards" }, ...STATUS_ICONS] as const).map(icon => {
                const selected = icon.id === "default" ? guidance.icon === null : guidance.icon === icon.id;
                const hiddenGlyph = icon.id === "hidden" || (icon.id === "default" && defaultHidden);
                return <Button key={icon.id} type="button" variant={selected ? "secondary" : "ghost"} aria-pressed={selected} className="h-8 w-full justify-between px-2" onClick={() => void write(`reportIcon.${kind}`, icon.id === "default" ? null : icon.id)}>
                  <span className="flex items-center gap-2">{hiddenGlyph ? <HiddenReportIcon /> : <StatusGlyph glyph={icon.id === "default" ? defaultIcon : icon.id as import("../shared/statuses").StatusIconName} />}{icon.name}</span>
                  {selected ? <Icon name="Check" aria-hidden className="size-3.5" /> : null}
                </Button>;
              })}
            </div>
            <div className="text-sm font-medium">Color</div>
            <Button type="button" variant="outline" size="sm" aria-pressed={guidance.color === null} className={cn("h-7", guidance.color === null && "ring-1 ring-ring")} onClick={() => void write(`reportColor.${kind}`, null)}>Default</Button>
            <div className="flex flex-wrap gap-1" role="group" aria-label={`${label} color`}>
              {COLOR_PALETTE.filter(color => color.value !== "lightseagreen").map(color => <span key={color.value} title={color.label}><Button type="button" variant="ghost" size="icon" className={cn("size-7", guidance.color === color.value && "ring-1 ring-ring")} aria-label={color.label} aria-pressed={guidance.color === color.value} onClick={() => void write(`reportColor.${kind}`, color.value)}><StatusColorDot status="todo" color={color.value} /></Button></span>)}
            </div>
          </PopoverContent>
        </Popover>
        <button type="button" aria-expanded={expanded} aria-controls={panel} onClick={() => { if (!stuck) setOpen(!open); }}
          className="flex min-w-0 flex-1 items-start justify-between gap-2 rounded-md p-1 text-left hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
          <span className="min-w-0">
            <span className="block break-all text-sm font-medium">{label}</span>
            {expanded ? null : guidance.when
              ? <span className="line-clamp-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">{guidance.when}</span>
              : <span className="block text-xs text-amber-600 dark:text-amber-400">No “When to send” text</span>}
            {hiddenReason && <span className="block text-xs text-muted-foreground">{hiddenReason}</span>}
          </span>
          <Icon name="ChevronRight" aria-hidden className={cn("mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none", expanded && "rotate-90")} />
        </button>
      </div>
      <div className="flex min-w-0 w-full items-center gap-2 pl-[38px] @[34rem]:w-auto @[34rem]:pl-0">
        <div className="min-w-0 flex-1 @[34rem]:w-40 @[34rem]:flex-none"><Select value={typeof value === "string" ? value : "none"} disabled={value == null} onValueChange={next => void write(key, next, query.refresh)}><SelectTrigger aria-label={`${label} recipient`} className="h-8 w-full"><SelectValue /></SelectTrigger><SelectContent>{[["none", "Nobody"], ["lead", "Lead"], ["manager", "Manager"], ["both", "Lead and manager"], ["up", "Up"]].map(([v, text]) => <SelectItem key={v} value={v}>{text}</SelectItem>)}</SelectContent></Select></div>
        <div className="w-28 shrink-0"><Select value={mode === "steer" ? "steer" : "queue"} disabled={value == null || value === "none" || (mode !== "queue" && mode !== "steer")} onValueChange={next => void write(modeKey, next, modeQuery.refresh)}><SelectTrigger aria-label={`${label} delivery mode`} className="h-8 w-full"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="queue">Queue</SelectItem><SelectItem value="steer">Steer</SelectItem></SelectContent></Select></div>
        <Button type="button" variant="ghost" size="icon" className="size-7 shrink-0 text-muted-foreground" aria-label={`Remove ${label}`} onClick={onRemove}><Icon name="Trash2" className="size-3.5" /></Button>
      </div>
    </div>
    <div id={panel} hidden={!expanded} className={expanded ? "grid gap-3 pt-2.5 @[34rem]:grid-cols-2 @[34rem]:pl-[38px]" : undefined}>
      <GuidanceInput name={`${label} when to send`} title="When to send" note="the sender reads this" field={`reportWhen.${kind}`} value={guidance.when} required write={write} onError={fieldError} />
      <GuidanceInput name={`${label} what to do`} title="What to do" note="the recipient reads this, optional" field={`reportAction.${kind}`} value={guidance.action} write={write} onError={fieldError} />
    </div>
    {(query.error || modeQuery.error) && <p role="alert" className="text-xs text-destructive">{query.error || modeQuery.error}</p>}
  </div>;
}


function GuidanceInput({name, title, note, field, value, required, write, onError}: {name: string; title: string; note: string; field: string; value: string | null; required?: boolean; write: (key: string, value: unknown, refresh?: () => Promise<unknown>, onError?: (error: unknown) => void) => Promise<boolean>; onError: (field: string, failed: boolean) => void}) {
  const id = useId();
  const [draft, setDraft] = useState(value ?? "");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (!error) setDraft(value ?? ""); }, [value]);
  const report = (message: string | null) => { setError(message); onError(field, message !== null); };
  const save = async () => {
    if (draft.replace(/\r\n?/g, "\n").trim().length > 500 || (required && !draft.trim() && value)) { report("Enter guidance up to 500 characters."); return; }
    if (draft.trim() === (value ?? "")) { report(null); return; }
    await write(field, draft, undefined, failure => report(errorMessage(failure))).then(ok => { if (ok) report(null); });
  };
  return <div className="min-w-0 space-y-1.5">
    <label htmlFor={id} className="block text-xs text-muted-foreground"><span className="text-sm font-medium text-foreground">{title}</span> · {note}</label>
    <Textarea id={id} aria-label={name} aria-invalid={error !== null} aria-describedby={error ? `${id}-error` : undefined} value={draft} placeholder={required ? "Missing guidance" : "Optional"} onChange={e => setDraft(e.target.value)} onBlur={() => void save()} onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); e.currentTarget.blur(); } }} />
    {error && <p id={`${id}-error`} role="alert" className="text-xs text-destructive">{error}</p>}
  </div>;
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
  { id: "git", Section: ({ project }) => <GitSyncSettings projectId={project.id} /> },
  { id: "manager", Section: ({ project }) => <AttentionSettings projectId={project.id} /> },
  { id: "notifications", Section: NotificationsSection },
  { id: "session-roles", Section: ({ project, onSaved }) => <SessionRolesSettings projectId={project.id} instructions={project.sessionRoleInstructions ?? ""} onSaved={onSaved} /> },
  { id: "active-cards", Section: ({ project }) => <ActiveLimitSettings projectId={project.id} /> },
  { id: "archiving", Section: ArchivingSection },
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
