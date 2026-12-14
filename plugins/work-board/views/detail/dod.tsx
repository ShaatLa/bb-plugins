import { useCallback, useEffect, useRef, useState } from "react";
import { useTasksRefresh } from "../../shell/refresh";
import { errorMessage } from "../../shared/errors";
import type { Task } from "../../shared/contract";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { dodContract } from "../../dod/rpc";
import { validDodItems } from "./dod-input";
import type { DodView } from "../../dod/store";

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
  const [mark, setMark] = useState<{ id: string; checked: boolean; prior: boolean; text: string; detail: string } | null>(null);
  const currentMark = mark && query.data?.items.find(item => item.id === mark.id && item.text === mark.text && item.checked === mark.prior);
  const canMark = editable && !task.archivedAt && !!currentMark;
  useEffect(() => {
    setMark(current => current && (!editable || task.archivedAt || !query.data?.items.some(item => item.id === current.id && item.text === current.text && item.checked === current.prior)) ? null : current);
    if (!editable || task.archivedAt || query.data?.frozen) setEditing(null);
  }, [editable, task.archivedAt, query.data]);
  const change = async (value: Change) => {
    if (!editable || task.archivedAt || query.data?.frozen || !query.data) return;
    setPending(true); setError(null);
    try { await rpc.call("dodChange", { key: task.id, change: value }); setDraft(""); setEditing(null); await refresh(); }
    catch (e) { setError(errorMessage(e)); await refresh(); }
    finally { setPending(false); }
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
    <ol className="m-0 list-none space-y-2 p-0">{items.map((item, index) => <li key={item.id}>
      <div className="flex flex-wrap items-center gap-2">
        <input aria-label={item.text} type="checkbox" checked={item.checked} disabled={!editable || Boolean(task.archivedAt) || pending} onChange={() => setMark({ id: item.id, text: item.text, prior: item.checked, checked: !item.checked, detail: "" })} />
        {canEdit && editing === item.id ? <input aria-label="Edit item" value={draft} onChange={event => setDraft(event.target.value)} /> : <span>{item.text}</span>}
        {canEdit && <span className="flex gap-2">
          {editing === item.id ? <button disabled={pending || !validDodItems([draft])} onClick={() => void change({ operation: "edit", id: item.id, text: draft })}>Save</button> : <button onClick={() => { setEditing(item.id); setDraft(item.text); }}>Edit</button>}
          <button disabled={pending || items.length === 1} onClick={() => void change({ operation: "remove", id: item.id })}>Remove</button>
          <button aria-label={`Move ${item.text} up`} disabled={pending || index === 0} onClick={() => { const ids = items.map(i => i.id); [ids[index - 1], ids[index]] = [ids[index]!, ids[index - 1]!]; void change({ operation: "reorder", ids }); }}>↑</button>
          <button aria-label={`Move ${item.text} down`} disabled={pending || index === items.length - 1} onClick={() => { const ids = items.map(i => i.id); [ids[index + 1], ids[index]] = [ids[index]!, ids[index + 1]!]; void change({ operation: "reorder", ids }); }}>↓</button>
        </span>}
      </div>
      {mark?.id === item.id && canMark && <div className="ml-6 flex flex-wrap items-end gap-2"><label className="min-w-0 max-w-full basis-full">{mark.checked ? "Evidence" : "Reason"}<input className="box-border w-full max-w-full" style={{ boxSizing: "border-box" }} value={mark.detail} onChange={event => setMark({ ...mark, detail: event.target.value })} /></label><button disabled={pending || !mark.detail.trim()} onClick={() => void saveMark()}>Save</button><button onClick={() => setMark(null)}>Cancel</button></div>}
    </li>)}</ol>
    {canEdit && items.length < 10 && editing === null && <div><input aria-label="New item" value={draft} onChange={event => setDraft(event.target.value)} /><button disabled={pending || !validDodItems([draft])} onClick={() => void change({ operation: "add", text: draft })}>Add item</button></div>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
