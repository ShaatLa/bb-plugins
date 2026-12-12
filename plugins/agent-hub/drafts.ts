import { useSyncExternalStore } from 'react';
import type { ExperimentalProviderModelPickerValue, ExperimentalPermissionModePickerProps, useSdk } from '@get-bb/plugin-sdk/app';
import type { Attachment } from './contract';

export const COMPOSE_KEY = 'bb-plugin-answers:page:compose';
export const DRAFTS_EVENT = 'answers:drafts', DRAFTS_ERROR = 'answers:drafts-error';
export const COMPOSE_PREFIX = `${COMPOSE_KEY}:`;
type HistoryInput = Awaited<ReturnType<ReturnType<typeof useSdk>['threads']['promptHistory']>>[number]['input'];
export type ComposeDraft = { replyTarget?: { quote: string; itemId: string; seq: number | null }; text: string; files: Attachment[]; historyInput?: HistoryInput; execution?: ExperimentalProviderModelPickerValue; permissionMode?: ExperimentalPermissionModePickerProps['value'] };
export const EMPTY_COMPOSE: ComposeDraft = { text: '', files: [] };
type RecordValue = { draft: ComposeDraft; rev: number; updatedAt: number };
const empty: RecordValue = { draft: EMPTY_COMPOSE, rev: 0, updatedAt: 0 };
const cache = new Map<string, { raw: string | null; value: RecordValue }>(), volatile = new Map<string, RecordValue>();
const listeners = new Set<() => void>(), none = new Set<string>();
let ids = none, idsKey = '', issue = '';
export const draftStorageIssue = () => issue;
function warn() { issue = 'Draft storage is full or unavailable. Some drafts are only in memory and may be lost when this page closes.'; console.error(issue); window.dispatchEvent(new Event(DRAFTS_ERROR)); }
const isEmpty = (draft: ComposeDraft) => !draft.text?.trim() && !draft.files?.length && !draft.replyTarget && !draft.execution && !draft.permissionMode;
function prune() {
  const records: { key:string; value:RecordValue }[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i); if (!key?.startsWith(COMPOSE_PREFIX)) continue;
    try { const value = JSON.parse(localStorage.getItem(key)!); if (value?.draft) records.push({ key, value }); } catch { /* leave malformed data alone */ }
  }
  const hasDraft = (draft: ComposeDraft) => !!(draft.text?.trim() || draft.files?.length || draft.replyTarget);
  records.sort((a,b) => Number(hasDraft(a.value.draft)) - Number(hasDraft(b.value.draft)) || a.value.updatedAt - b.value.updatedAt);
  for (const row of [...records]) {
    if (isEmpty(row.value.draft) && Date.now() - row.value.updatedAt > 86400000 || records.length > 50) {
      if (!isEmpty(row.value.draft)) { volatile.set(row.key.slice(COMPOSE_PREFIX.length), row.value); warn(); }
      localStorage.removeItem(row.key); records.splice(records.indexOf(row), 1);
    }
  }
}
function persist(id: string, value: RecordValue) {
  const key = COMPOSE_PREFIX + id, raw = JSON.stringify(value);
  try { localStorage.setItem(key, raw); volatile.delete(id); cache.set(id, { raw, value }); }
  catch {
    volatile.set(id, value);
    if (!value.draft.text.trim() && !value.draft.files.length && !value.draft.replyTarget) { try { localStorage.removeItem(key); } catch { /* reported below */ } }
    warn();
  }
}
// Remove the old map before copying, so migration can use the space it occupied.
function migrate() {
  try {
    const raw = localStorage.getItem(COMPOSE_KEY); if (raw === null) return;
    const old = JSON.parse(raw) as Record<string, ComposeDraft>;
    const pending = Object.entries(old).filter(([id]) => localStorage.getItem(COMPOSE_PREFIX + id) === null);
    for (const [id, draft] of pending) volatile.set(id, { draft, rev: 1, updatedAt: Date.now() });
    localStorage.removeItem(COMPOSE_KEY);
    for (const [id] of pending) persist(id, volatile.get(id)!);
    prune();
  } catch { warn(); }
}
export function readDraft(id: string): RecordValue {
  migrate();
  const unsaved = volatile.get(id); if (unsaved) return unsaved;
  let raw: string | null = null;
  try { raw = localStorage.getItem(COMPOSE_PREFIX + id); } catch { return cache.get(id)?.value ?? empty; }
  const previous = cache.get(id); if (previous?.raw === raw) return previous.value;
  let value = empty;
  try { if (raw) { const parsed = JSON.parse(raw); if (parsed?.draft) value = parsed; } } catch { /* preserve malformed storage */ }
  cache.set(id, { raw, value }); return value;
}
function notify() { for (const listener of listeners) listener(); }
export function subscribeDrafts(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => { if (event.key === null || event.key === COMPOSE_KEY || event.key.startsWith(COMPOSE_PREFIX)) notify(); });
  window.addEventListener(DRAFTS_EVENT, notify);
  try { prune(); } catch { warn(); }
}
export function writeDraft(id: string, update: (draft: ComposeDraft) => ComposeDraft): RecordValue {
  const before = readDraft(id), draft = update(before.draft);
  if (draft === before.draft) return before;
  const value = { draft, rev: (Number(before.rev) || 0) + 1, updatedAt: Date.now() };
  persist(id, value);
  try { prune(); } catch { warn(); }
  window.dispatchEvent(new Event(DRAFTS_EVENT)); return value;
}
function snapshot() {
  migrate(); const found = new Set<string>(volatile.keys());
  try { for (let i = 0; i < localStorage.length; i++) { const key = localStorage.key(i); if (key?.startsWith(COMPOSE_PREFIX)) found.add(key.slice(COMPOSE_PREFIX.length)); } } catch { /* storage unavailable */ }
  const active = [...found].filter(id => { const draft = readDraft(id).draft; return draft.text?.trim() || draft.files?.length || draft.replyTarget; }).sort();
  const next = JSON.stringify(active); if (next !== idsKey) { idsKey = next; ids = new Set(active); }
  return ids;
}
export const useDraftThreads = () => useSyncExternalStore(subscribeDrafts, snapshot, () => none);
