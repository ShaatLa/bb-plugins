import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTasksRefresh } from "../../shell/refresh";
import { errorMessage } from "../../shared/errors";
import type { Task } from "../../shared/contract";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { dodContract } from "../../dod/rpc";
import { validDodItems } from "./dod-input";
import type { DodView } from "../../dod/store";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

type Change = { operation: "add"; text: string } | { operation: "edit"; id: string; text: string } | { operation: "remove"; id: string } | { operation: "reorder"; ids: string[] };
type FocusOwner = { form: HTMLElement; active: boolean };

export function DodColumns({ gutter, control, children }: { gutter?: ReactNode; control: ReactNode; children?: ReactNode }) {
  return <div className="flex min-w-0 items-start gap-2">{gutter && <div className="w-7 shrink-0">{gutter}</div>}<div data-dod-column className="flex w-4 shrink-0 justify-center">{control}</div>{children}</div>;
}

export function DefinitionOfDone({ task, editable, session, closed = false }: { task: Task; editable: boolean; session: boolean; closed?: boolean }) {
  const rpc = useRpc<typeof dodContract>();
  const { generation } = useTasksRefresh();
  const sequence = useRef(0);
  const [query, setQuery] = useState<{ data?: DodView | null; error: string | null }>({ error: null });
  const refresh = useCallback(async () => {
    const current = ++sequence.current;
    try { const result = await rpc.call("dodShow", { key: task.id }); if (current === sequence.current) setQuery({ data: result.dod, error: null }); }
    catch (e) { if (current === sequence.current) setQuery(state => ({ ...state, error: errorMessage(e) })); }
  }, [rpc, task.id]);
  useEffect(() => { void refresh(); return () => { sequence.current++; }; }, [refresh, generation]);
  const taskChanged = (payload: unknown) => {
    const id = typeof payload === "object" && payload !== null ? Reflect.get(payload, "taskId") : null;
    if (typeof id !== "string" || id === task.id) void refresh();
  };
  useRealtime("tasks:changed", taskChanged);
  useRealtime("comments:changed", taskChanged);
  useRealtime("projects:changed", (payload) => {
    const id = typeof payload === "object" && payload !== null ? Reflect.get(payload, "projectId") : null;
    if (typeof id !== "string" || id === task.projectId) void refresh();
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  useEffect(() => { setOpenMenu(null); }, [task.id]);
  useEffect(() => {
    if (!editable || task.archivedAt || !query.data || query.data.frozen) setOpenMenu(null);
    else setOpenMenu(id => id && (id === editing || !query.data?.items.some(item => item.id === id)) ? null : id);
  }, [editable, task.archivedAt, query.data, editing]);
  const instructions = useId();
  const list = useRef<HTMLOListElement>(null);
  const addTrigger = useRef<HTMLButtonElement>(null);
  const section = useRef<HTMLElement>(null);
  const restoreInput = useRef<{ input: HTMLInputElement; owner: FocusOwner } | null>(null);
  const returnFocus = useRef<{ kind: "add"; owner?: FocusOwner } | { kind: "edit"; id: string; owner?: FocusOwner } | { kind: "handle"; id: string; taskId: string } | null>(null);
  const focusOwner = useRef<FocusOwner | null>(null);
  const [inputMode, setInputMode] = useState<"touch" | "mouse" | null>(null);
  const [hoveredHandle, setHoveredHandle] = useState<string | null>(null);
  useEffect(() => {
    const focusChanged = (event: FocusEvent) => { const owner = focusOwner.current; if (owner && !owner.form.contains(event.target as Node)) owner.active = false; };
    const pointerDown = (event: PointerEvent) => {
      const owner = focusOwner.current;
      if (owner && !owner.form.contains(event.target as Node)) owner.active = false;
      if (event.pointerType === "touch") setInputMode("touch"); else if (event.pointerType === "mouse") setInputMode("mouse");
    };
    const pointerMove = (event: PointerEvent) => { if (event.pointerType === "mouse") setInputMode("mouse"); };
    document.addEventListener("focusin", focusChanged);
    document.addEventListener("pointerdown", pointerDown, true);
    document.addEventListener("pointermove", pointerMove, true);
    return () => { document.removeEventListener("focusin", focusChanged); document.removeEventListener("pointerdown", pointerDown, true); document.removeEventListener("pointermove", pointerMove, true); };
  }, []);
  const openingEdit = useRef(false);
  useEffect(() => {
    if (!pending && restoreInput.current) {
      const { input, owner } = restoreInput.current;
      restoreInput.current = null;
      if (focusOwner.current === owner) focusOwner.current = null;
      if (owner.active && input.isConnected && document.activeElement === document.body) input.focus();
    }
    if (pending || adding || editing || !returnFocus.current) return;
    const target = returnFocus.current;
    returnFocus.current = null;
    if (target.kind !== "handle" && target.owner) { focusOwner.current = null; if (!target.owner.active) return; }
    if (target.kind !== "handle" && document.activeElement !== document.body) return;
    if (target.kind === "add") {
      if (addTrigger.current) addTrigger.current.focus();
      else {
        const checkboxes = list.current?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:not(:disabled)');
        checkboxes?.item(checkboxes.length - 1)?.focus();
      }
    } else if (target.kind === "edit") Array.from(list.current?.querySelectorAll<HTMLButtonElement>("[data-dod-action]") ?? []).find(button => button.dataset.dodAction === target.id)?.focus();
    else if (target.taskId === task.id && document.activeElement === document.body) Array.from(list.current?.querySelectorAll<HTMLButtonElement>("[data-dod-handle]") ?? []).find(button => button.dataset.dodHandle === target.id)?.focus();
  }, [pending, adding, editing, task.id]);
  const drag = useRef<{ id: string; taskId: string; initial: string[]; current: string[]; pointerId: number | null; bounds: { top: number; bottom: number }[]; pickupY: number } | null>(null);
  const [dragOrder, setDragOrder] = useState<string[] | null>(null);
  const [dragged, setDragged] = useState<string | null>(null);
  const live = useRef({ taskId: task.id, editable, archived: !!task.archivedAt, data: query.data, pending });
  live.current = { taskId: task.id, editable, archived: !!task.archivedAt, data: query.data, pending };
  useEffect(() => {
    if (dragged && drag.current?.pointerId === null) {
      const handle = Array.from(list.current?.querySelectorAll<HTMLButtonElement>("[data-dod-handle]") ?? []).find(button => button.dataset.dodHandle === dragged);
      handle?.focus();
    }
  }, [dragged, dragOrder]);
  const scrollFrame = useRef<number | null>(null);
  const cancelDrag = () => { if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current); scrollFrame.current = null; drag.current = null; setDragOrder(null); setDragged(null); };
  useEffect(() => () => { if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current); }, []);
  const validDrag = () => {
    const d = drag.current, now = live.current;
    return !!d && now.taskId === d.taskId && now.editable && !now.archived && !now.pending && !!now.data && !now.data.frozen && JSON.stringify(now.data.items.map(item => item.id)) === JSON.stringify(d.initial);
  };
  useEffect(() => { if (drag.current && !validDrag()) cancelDrag(); }, [task.id, editable, task.archivedAt, query.data, pending]);
  const startDrag = (id: string, pointerId: number | null, pointerY = 0) => {
    if (!query.data || !editable || task.archivedAt || query.data.frozen || pending) return;
    const ids = query.data.items.map(item => item.id);
    const listTop = list.current?.getBoundingClientRect().top ?? 0;
    const bounds = Array.from(list.current?.querySelectorAll<HTMLElement>("[data-dod-id]") ?? []).map(row => {
      const rect = row.getBoundingClientRect();
      return { top: rect.top - listTop, bottom: rect.top + rect.height - listTop };
    });
    drag.current = { id, taskId: task.id, initial: ids, current: ids, pointerId, bounds, pickupY: pointerY - listTop };
    setDragOrder(ids); setDragged(id);
  };
  const moveDrag = (target: number) => {
    const d = drag.current;
    if (!d || !validDrag() || target < 0 || target >= d.current.length) return;
    const next = [...d.current], index = next.indexOf(d.id);
    if (target === index) return;
    next.splice(target, 0, next.splice(index, 1)[0]!);
    d.current = next; setDragOrder(next);
  };
  const updatePointer = (clientY: number) => {
    const current = drag.current;
    if (!current || !list.current || !validDrag()) return;
    const position = clientY - list.current.getBoundingClientRect().top;
    const origin = current.initial.indexOf(current.id);
    let target = origin;
    if (position < current.pickupY) {
      for (let i = origin - 1; i >= 0; i--) if (position <= current.bounds[i]!.bottom) target = i;
    } else if (position > current.pickupY) {
      for (let i = origin + 1; i < current.bounds.length; i++) if (position >= current.bounds[i]!.top) target = i;
    }
    moveDrag(target);
  };
  const pointerPosition = useRef({ x: 0, y: 0 });
  const scrollAtEdge = () => {
    scrollFrame.current = null;
    if (!drag.current || !validDrag() || !list.current) return;
    let panel = list.current.parentElement;
    while (panel && !(panel.scrollHeight > panel.clientHeight && /(auto|scroll)/.test(getComputedStyle(panel).overflowY))) panel = panel.parentElement;
    if (!panel) return;
    const rect = panel.getBoundingClientRect();
    const { x, y } = pointerPosition.current;
    if (x < rect.left || x > rect.right) return;
    const delta = y < rect.top + 36 && y >= rect.top ? -12 : y > rect.bottom - 36 && y <= rect.bottom ? 12 : 0;
    if (!delta) return;
    const before = panel.scrollTop;
    panel.scrollTop += delta;
    if (before === panel.scrollTop) return;
    updatePointer(y);
    scrollFrame.current = requestAnimationFrame(scrollAtEdge);
  };
  const finishDrag = (commit: boolean) => {
    const d = drag.current;
    const valid = validDrag();
    const focusedHandle = d?.pointerId === null && Array.from(list.current?.querySelectorAll<HTMLButtonElement>("[data-dod-handle]") ?? []).some(button => button.dataset.dodHandle === d.id && document.activeElement === button);
    cancelDrag();
    if (commit && valid && d && JSON.stringify(d.initial) !== JSON.stringify(d.current)) void change({ operation: "reorder", ids: d.current }, focusedHandle ? { id: d.id, taskId: d.taskId } : undefined);
  };
  const [mark, setMark] = useState<{ id: string; checked: boolean; prior: boolean; text: string; detail: string } | null>(null);
  const currentMark = mark && query.data?.items.find(item => item.id === mark.id && item.text === mark.text && item.checked === mark.prior);
  const canMark = editable && !task.archivedAt && !!currentMark;
  useEffect(() => {
    setMark(current => current && (!editable || task.archivedAt || !query.data?.items.some(item => item.id === current.id && item.text === current.text && item.checked === current.prior)) ? null : current);
    if (!editable || task.archivedAt || query.data?.frozen) { setEditing(null); setAdding(false); }
  }, [editable, task.archivedAt, query.data]);
  const change = async (value: Change, focusHandle?: { id: string; taskId: string }) => {
    if (!editable || task.archivedAt || query.data?.frozen || !query.data) return;
    const form = value.operation === "add" || value.operation === "edit" ? section.current?.querySelector<HTMLElement>('[data-dod-form]') : null;
    const input = form?.querySelector<HTMLInputElement>('input');
    let ownsFocus = !!form?.contains(document.activeElement);
    const owner: FocusOwner | null = form && ownsFocus ? { form, active: true } : null;
    focusOwner.current = owner;
    const onFocus = (event: FocusEvent) => { if (!form?.contains(event.target as Node)) ownsFocus = false; };
    document.addEventListener("focusin", onFocus);
    setPending(true); setError(null);
    try { await rpc.call("dodChange", { key: task.id, change: value }); if (form && (!form.isConnected || live.current.taskId !== task.id)) return; if (ownsFocus && owner?.active && value.operation === "edit") returnFocus.current = { kind: "edit", id: value.id, owner }; else if (ownsFocus && owner?.active && value.operation === "add") returnFocus.current = { kind: "add", owner }; setDraft(""); setEditing(null); setAdding(false); await refresh(); }
    catch (e) { if (form && (!form.isConnected || live.current.taskId !== task.id)) return; setError(errorMessage(e)); await refresh(); if (ownsFocus && owner?.active && input && form?.isConnected && document.activeElement === document.body) restoreInput.current = { input, owner }; }
    finally {
      document.removeEventListener("focusin", onFocus);
      if (focusHandle && document.activeElement === document.body) returnFocus.current = { kind: "handle", ...focusHandle };
      setPending(false);
    }
  };
  const saveMark = async () => {
    if (!mark?.detail.trim() || !canMark) return;
    setPending(true); setError(null);
    try { const result = await rpc.call("dodSetChecked", { key: task.id, id: mark.id, checked: mark.checked, detail: mark.detail, expectedItemText: mark.text, expectedChecked: mark.prior }); if ("error" in result) { setMark(null); setError(result.error.message); await refresh(); return; } setMark(null); await refresh(); }
    catch (e) { setError(errorMessage(e)); await refresh(); }
    finally { setPending(false); }
  };
  if (query.error && query.data === undefined) return <p role="alert">Definition of done: {query.error}</p>;
  if (query.data === undefined) return <p>Loading Definition of done…</p>;
  if (!query.data) return null;
  const { items, frozen } = query.data;
  const canEdit = editable && !task.archivedAt && !frozen;
  return <section ref={section} aria-label="Definition of done" className="my-4 space-y-2 text-sm [&_button]:rounded [&_button]:px-2 [&_button]:py-1 [&_button]:hover:bg-state-hover [&_button:disabled]:opacity-50 [&_input:not([type=checkbox])]:rounded [&_input:not([type=checkbox])]:border [&_input:not([type=checkbox])]:border-input [&_input:not([type=checkbox])]:px-2 [&_input:not([type=checkbox])]:py-1">
    <h2 className="flex items-center gap-1 font-semibold">Definition of done <TooltipProvider><Tooltip><TooltipTrigger asChild><button type="button" aria-label={task.archivedAt ? "Archived card: list cannot be edited" : frozen ? "List is frozen after plan approval or entry into work" : closed ? "Closed card: list cannot be edited" : !editable ? "You do not have permission to edit this list" : "List can be edited"}><Icon name={canEdit ? "Edit" : "Lock"} aria-hidden="true" className="size-3.5" /></button></TooltipTrigger><TooltipContent>{task.archivedAt ? "Archived card: list cannot be edited" : frozen ? "List is frozen after plan approval or entry into work" : closed ? "Closed card: list cannot be edited" : !editable ? "You do not have permission to edit this list" : "List can be edited"}</TooltipContent></Tooltip></TooltipProvider></h2>
    {session && <p className="text-sm">Use work_board_authorize_dod for the exact change or check, then pass its authorization to the matching <code>bb work-board dod add|edit|remove|reorder|check|uncheck</code> command. A manager can authorize a setting change and use <code>bb work-board dod setting</code>, or authorize an override and use <code>bb work-board update --status</code> with the override reason and authorization.</p>}
    <p id={instructions} className="sr-only">Drag to reorder. Press Space to pick up, use arrow keys, then Space or Enter to save. Escape cancels.</p>
    <p className="sr-only" role="status">{dragged && dragOrder ? `${items.find(item => item.id === dragged)?.text}, position ${dragOrder.indexOf(dragged) + 1} of ${items.length}` : ""}</p>
    <ol ref={list} className="m-0 list-none space-y-2 p-0" onPointerMove={event => {
      if (drag.current?.pointerId !== event.pointerId) return;
      pointerPosition.current = { x: event.clientX, y: event.clientY };
      updatePointer(event.clientY);
      if (scrollFrame.current === null && event.clientY - event.currentTarget.getBoundingClientRect().top !== drag.current.pickupY) scrollFrame.current = requestAnimationFrame(scrollAtEdge);
    }} onPointerUp={event => { if (drag.current?.pointerId === event.pointerId) finishDrag(true); }} onPointerCancel={() => finishDrag(false)} onLostPointerCapture={() => finishDrag(false)}>
    {(dragOrder ? dragOrder.map(id => items.find(item => item.id === id)).filter((item): item is typeof items[number] => !!item) : items).map((item, index) => <li key={item.id} data-dod-id={item.id} className={`group ${dragged === item.id ? "rounded bg-state-hover ring-1 ring-border" : ""}`}>
      <DodColumns gutter={canEdit ? (editing !== item.id ? <Button data-dod-handle={item.id} style={inputMode === "touch" ? { opacity: 1 } : inputMode === "mouse" ? { opacity: hoveredHandle === item.id ? 1 : 0 } : undefined} type="button" variant="ghost" size="icon" className="size-7 shrink-0 transition-opacity [@media(hover:hover)]:opacity-0 hover:!opacity-100 focus:!opacity-100 touch-none cursor-grab active:cursor-grabbing" aria-label={`Move ${item.text}`} aria-describedby={instructions} aria-pressed={dragged === item.id} disabled={pending} onPointerEnter={event => { if (event.pointerType === "mouse") setHoveredHandle(item.id); }} onPointerLeave={event => { if (event.pointerType === "mouse") setHoveredHandle(null); }} onPointerDown={event => { if (event.button !== 0 || drag.current) return; event.preventDefault(); list.current?.setPointerCapture(event.pointerId); startDrag(item.id, event.pointerId, event.clientY); }} onBlur={() => { if (drag.current?.pointerId === null) finishDrag(false); }} onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); finishDrag(false); } else if (event.key === " " || event.key === "Enter") { event.preventDefault(); if (drag.current) finishDrag(true); else if (event.key === " ") startDrag(item.id, null); } else if (drag.current?.pointerId === null && (event.key === "ArrowUp" || event.key === "ArrowDown")) { event.preventDefault(); moveDrag(index + (event.key === "ArrowUp" ? -1 : 1)); } }}><Icon name="DragDropVertical" aria-hidden="true" className="size-4" /></Button> : <span aria-hidden="true" className="block size-7" />) : null} control={<input className={`size-4 shrink-0 ${editing === item.id ? "mt-1" : ""}`} style={editing === item.id ? undefined : { marginTop: "calc((1lh - 1rem) / 2)" }} aria-label={item.text} type="checkbox" checked={item.checked} disabled={!editable || Boolean(task.archivedAt) || pending} onChange={() => setMark({ id: item.id, text: item.text, prior: item.checked, checked: !item.checked, detail: "" })} />}>
        {canEdit && editing === item.id ? <div data-dod-form className="min-w-0 flex-1"><input autoFocus className="w-full" aria-label="Edit item" value={draft} onChange={event => setDraft(event.target.value)} /><div className="pt-4"><button disabled={pending || !validDodItems([draft])} onClick={() => void change({ operation: "edit", id: item.id, text: draft })}>Save</button><button onClick={() => { returnFocus.current = { kind: "edit", id: item.id }; setEditing(null); setDraft(""); }}>Cancel</button></div></div> : <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{item.text}</span>}
        {canEdit && editing !== item.id && <div style={{ marginTop: "calc((1lh - 1.75rem) / 2)" }} className={`flex shrink-0 items-start gap-1 transition-opacity [@media(hover:hover)]:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 ${dragged === item.id || (openMenu && editing !== openMenu && items.some(entry => entry.id === openMenu)) ? "!opacity-100" : ""}`}>
          <DropdownMenu onOpenChange={open => setOpenMenu(open ? item.id : null)}><DropdownMenuTrigger asChild><Button data-dod-action={item.id} type="button" variant="ghost" size="icon" className="size-7" aria-label={`Actions for ${item.text}`} disabled={pending || !!dragged}><Icon name="MoreHorizontal" aria-hidden="true" className="size-4" /></Button></DropdownMenuTrigger><DropdownMenuContent align="end" onCloseAutoFocus={event => { if (openingEdit.current) { event.preventDefault(); openingEdit.current = false; } }}><DropdownMenuItem onSelect={() => { openingEdit.current = true; setAdding(false); setEditing(item.id); setDraft(item.text); }}>Edit</DropdownMenuItem><DropdownMenuItem disabled={items.length === 1} onSelect={() => void change({ operation: "remove", id: item.id })}>Remove</DropdownMenuItem></DropdownMenuContent></DropdownMenu>
        </div>}
      </DodColumns>
      {mark?.id === item.id && canMark && <div className={`${canEdit ? "ml-14" : "ml-6"} flex flex-wrap items-end gap-2`}><label className="min-w-0 max-w-full basis-full">{mark.checked ? "Evidence" : "Reason"}<input className="box-border w-full max-w-full" style={{ boxSizing: "border-box" }} value={mark.detail} onChange={event => setMark({ ...mark, detail: event.target.value })} /></label><button disabled={pending || !mark.detail.trim()} onClick={() => void saveMark()}>Save</button><button onClick={() => setMark(null)}>Cancel</button></div>}
    </li>)}</ol>
    {canEdit && items.length < 10 && editing === null && <div className="pt-3" data-dod-add-row>{adding ? <DodColumns gutter={<span aria-hidden="true" className="block size-7" />} control={null}><div data-dod-form className="min-w-0 flex-1"><input autoFocus className="w-full" aria-label="New item" value={draft} onChange={event => setDraft(event.target.value)} /><div className="pt-4"><button disabled={pending || !validDodItems([draft])} onClick={() => void change({ operation: "add", text: draft })}>Save</button><button onClick={() => { returnFocus.current = { kind: "add" }; setAdding(false); setDraft(""); }}>Cancel</button></div></div></DodColumns> : <DodColumns gutter={canEdit ? <span aria-hidden="true" className="block size-7" /> : null} control={<Button asChild size="icon" variant="ghost" className="size-6 shrink-0 text-muted-foreground"><button ref={addTrigger} type="button" aria-label="Add item" title="Add item" onClick={() => { setDraft(""); setAdding(true); }}><Icon name="Plus" className="size-3.5" /></button></Button>} />}</div>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
