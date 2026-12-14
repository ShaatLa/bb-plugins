import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTasksRefresh } from "../../shell/refresh";
import { errorMessage } from "../../shared/errors";
import type { Task } from "../../shared/contract";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { dodContract } from "../../dod/rpc";
import { validDodItems } from "./dod-input";
import type { DodView } from "../../dod/store";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

type Change = { operation: "add"; text: string } | { operation: "edit"; id: string; text: string } | { operation: "remove"; id: string } | { operation: "reorder"; ids: string[] };

export function DefinitionOfDone({ task, editable, session }: { task: Task; editable: boolean; session: boolean }) {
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
  const instructions = useId();
  const list = useRef<HTMLOListElement>(null);
  const addTrigger = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<{ kind: "add" } | { kind: "edit"; id: string } | { kind: "handle"; id: string; taskId: string } | null>(null);
  const openingEdit = useRef(false);
  useEffect(() => {
    if (pending || adding || editing || !returnFocus.current) return;
    const target = returnFocus.current;
    returnFocus.current = null;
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
  const cancelDrag = () => { drag.current = null; setDragOrder(null); setDragged(null); };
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
    setPending(true); setError(null);
    try { await rpc.call("dodChange", { key: task.id, change: value }); if (value.operation === "edit") returnFocus.current = { kind: "edit", id: value.id }; else if (value.operation === "add") returnFocus.current = { kind: "add" }; setDraft(""); setEditing(null); setAdding(false); await refresh(); }
    catch (e) { setError(errorMessage(e)); await refresh(); }
    finally {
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
  return <section aria-label="Definition of done" className="my-4 space-y-2 text-sm [&_button]:rounded [&_button]:px-2 [&_button]:py-1 [&_button]:hover:bg-state-hover [&_button:disabled]:opacity-50 [&_input:not([type=checkbox])]:rounded [&_input:not([type=checkbox])]:border [&_input:not([type=checkbox])]:border-input [&_input:not([type=checkbox])]:px-2 [&_input:not([type=checkbox])]:py-1">
    <h2 className="font-semibold">Definition of done</h2>
    {frozen && <p className="text-sm text-muted-foreground">Frozen after plan approval or entry into work.</p>}
    {session && <p className="text-sm">Use work_board_authorize_dod for the exact change or check, then pass its authorization to the matching <code>bb work-board dod add|edit|remove|reorder|check|uncheck</code> command. A manager can authorize a setting change and use <code>bb work-board dod setting</code>, or authorize an override and use <code>bb work-board update --status</code> with the override reason and authorization.</p>}
    <p id={instructions} className="sr-only">Drag to reorder. Press Space to pick up, use arrow keys, then Space or Enter to save. Escape cancels.</p>
    <p className="sr-only" role="status">{dragged && dragOrder ? `${items.find(item => item.id === dragged)?.text}, position ${dragOrder.indexOf(dragged) + 1} of ${items.length}` : ""}</p>
    <ol ref={list} className="m-0 list-none space-y-2 p-0" onPointerMove={event => {
      if (drag.current?.pointerId !== event.pointerId) return;
      const position = event.clientY - event.currentTarget.getBoundingClientRect().top;
      const current = drag.current;
      const origin = current.initial.indexOf(current.id);
      let target = origin;
      if (position < current.pickupY) {
        for (let i = origin - 1; i >= 0; i--) if (position <= current.bounds[i]!.bottom) target = i;
      } else if (position > current.pickupY) {
        for (let i = origin + 1; i < current.bounds.length; i++) if (position >= current.bounds[i]!.top) target = i;
      }
      moveDrag(target);
    }} onPointerUp={event => { if (drag.current?.pointerId === event.pointerId) finishDrag(true); }} onPointerCancel={() => finishDrag(false)} onLostPointerCapture={() => finishDrag(false)}>
    {(dragOrder ? dragOrder.map(id => items.find(item => item.id === id)).filter((item): item is typeof items[number] => !!item) : items).map((item, index) => <li key={item.id} data-dod-id={item.id} className={`group ${dragged === item.id ? "rounded bg-state-hover ring-1 ring-border" : ""}`}>
      <div className="flex min-w-0 items-start gap-2">
        <input className="mt-1 shrink-0" aria-label={item.text} type="checkbox" checked={item.checked} disabled={!editable || Boolean(task.archivedAt) || pending} onChange={() => setMark({ id: item.id, text: item.text, prior: item.checked, checked: !item.checked, detail: "" })} />
        {canEdit && editing === item.id ? <div className="min-w-0 flex-1"><input autoFocus className="w-full" aria-label="Edit item" value={draft} onChange={event => setDraft(event.target.value)} /><div><button disabled={pending || !validDodItems([draft])} onClick={() => void change({ operation: "edit", id: item.id, text: draft })}>Save</button><button onClick={() => { returnFocus.current = { kind: "edit", id: item.id }; setEditing(null); setDraft(""); }}>Cancel</button></div></div> : <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{item.text}</span>}
        {canEdit && editing !== item.id && <div className={`flex shrink-0 items-start gap-1 transition-opacity [@media(hover:hover)]:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 ${dragged === item.id ? "!opacity-100" : ""}`}>
          <Button data-dod-handle={item.id} type="button" variant="ghost" size="icon" className="size-7 touch-none cursor-grab active:cursor-grabbing" aria-label={`Move ${item.text}`} aria-describedby={instructions} aria-pressed={dragged === item.id} disabled={pending} onPointerDown={event => { if (event.button !== 0 || drag.current) return; event.preventDefault(); list.current?.setPointerCapture(event.pointerId); startDrag(item.id, event.pointerId, event.clientY); }} onBlur={() => { if (drag.current?.pointerId === null) finishDrag(false); }} onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); finishDrag(false); } else if (event.key === " " || event.key === "Enter") { event.preventDefault(); if (drag.current) finishDrag(true); else if (event.key === " ") startDrag(item.id, null); } else if (drag.current?.pointerId === null && (event.key === "ArrowUp" || event.key === "ArrowDown")) { event.preventDefault(); moveDrag(index + (event.key === "ArrowUp" ? -1 : 1)); } }}><span aria-hidden="true">⠿</span></Button>
          <DropdownMenu><DropdownMenuTrigger asChild><Button data-dod-action={item.id} type="button" variant="ghost" size="icon" className="size-7" aria-label={`Actions for ${item.text}`} disabled={pending || !!dragged}>⋯</Button></DropdownMenuTrigger><DropdownMenuContent align="end" onCloseAutoFocus={event => { if (openingEdit.current) { event.preventDefault(); openingEdit.current = false; } }}><DropdownMenuItem onSelect={() => { openingEdit.current = true; setAdding(false); setEditing(item.id); setDraft(item.text); }}>Edit</DropdownMenuItem><DropdownMenuItem disabled={items.length === 1} onSelect={() => void change({ operation: "remove", id: item.id })}>Remove</DropdownMenuItem></DropdownMenuContent></DropdownMenu>
        </div>}
      </div>
      {mark?.id === item.id && canMark && <div className="ml-6 flex flex-wrap items-end gap-2"><label className="min-w-0 max-w-full basis-full">{mark.checked ? "Evidence" : "Reason"}<input className="box-border w-full max-w-full" style={{ boxSizing: "border-box" }} value={mark.detail} onChange={event => setMark({ ...mark, detail: event.target.value })} /></label><button disabled={pending || !mark.detail.trim()} onClick={() => void saveMark()}>Save</button><button onClick={() => setMark(null)}>Cancel</button></div>}
    </li>)}</ol>
    {canEdit && items.length < 10 && editing === null && (adding ? <div><input autoFocus className="w-full" aria-label="New item" value={draft} onChange={event => setDraft(event.target.value)} /><div><button disabled={pending || !validDodItems([draft])} onClick={() => void change({ operation: "add", text: draft })}>Save</button><button onClick={() => { returnFocus.current = { kind: "add" }; setAdding(false); setDraft(""); }}>Cancel</button></div></div> : <button ref={addTrigger} onClick={() => { setDraft(""); setAdding(true); }}>Add item</button>)}
    {error && <p role="alert">{error}</p>}
  </section>;
}
