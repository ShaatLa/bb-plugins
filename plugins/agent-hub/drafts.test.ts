// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { COMPOSE_KEY, COMPOSE_PREFIX, readDraft, writeDraft } from './drafts';

afterEach(() => localStorage.clear());

it('migrates the old map once without replacing a newer per-thread draft', () => {
  localStorage.setItem(COMPOSE_KEY, JSON.stringify({ thr_one:{ text:'Old', files:[] }, thr_two:{ text:'Preserved', files:[] } }));
  localStorage.setItem(COMPOSE_PREFIX + 'thr_one', JSON.stringify({ draft:{ text:'New', files:[] }, rev:'new', updatedAt:2 }));
  expect(readDraft('thr_one').draft.text).toBe('New');
  expect(readDraft('thr_two').draft.text).toBe('Preserved');
  expect(localStorage.getItem(COMPOSE_KEY)).toBeNull();
  expect(readDraft('thr_two').draft.text).toBe('Preserved');
});

it('keeps independent document edits when storage events arrive late', () => {
  const one = writeDraft('thr_one', () => ({ text:'First', files:[] }))!;
  const old = localStorage.getItem(COMPOSE_PREFIX + 'thr_one');
  const newer = JSON.stringify({ draft:{ text:'Newer', files:[] }, rev:'newer', updatedAt:one.updatedAt + 1 });
  localStorage.setItem(COMPOSE_PREFIX + 'thr_one', newer);
  localStorage.setItem(COMPOSE_PREFIX + 'thr_two', JSON.stringify({ draft:{ text:'Second', files:[] }, rev:'second', updatedAt:one.updatedAt + 1 }));
  expect(readDraft('thr_one').draft.text).toBe('Newer');
  writeDraft('thr_three', () => ({ text:'Third', files:[] }));
  window.dispatchEvent(new StorageEvent('storage', { key:COMPOSE_PREFIX + 'thr_one', oldValue:null, newValue:old }));
  expect(readDraft('thr_one').draft.text).toBe('Newer');
  expect(readDraft('thr_two').draft.text).toBe('Second');
  expect(readDraft('thr_three').draft.text).toBe('Third');
});

it('writes and migrates without crypto.randomUUID', () => {
  const original = crypto.randomUUID;
  Object.defineProperty(crypto, 'randomUUID', { configurable:true, value:undefined });
  try {
    localStorage.setItem(COMPOSE_KEY, JSON.stringify({ thr_no_crypto:{ text:'Legacy', files:[] } }));
    expect(readDraft('thr_no_crypto').draft.text).toBe('Legacy');
    writeDraft('thr_no_crypto', draft => ({ ...draft, text:'Edited' }));
    expect(readDraft('thr_no_crypto').draft.text).toBe('Edited');
  } finally { Object.defineProperty(crypto, 'randomUUID', { configurable:true, value:original }); }
});
it('keeps migration drafts in memory and reports a quota failure', () => {
  const set = Storage.prototype.setItem, errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  localStorage.setItem(COMPOSE_KEY, JSON.stringify({ thr_quota:{ text:'Recover me', files:[] } }));
  const fail = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key, value) { if (key === COMPOSE_PREFIX + 'thr_quota') throw new Error('QuotaExceeded'); return set.call(this, key, value); });
  try {
    expect(readDraft('thr_quota').draft.text).toBe('Recover me');
    expect(localStorage.getItem(COMPOSE_KEY)).toBeNull();
    expect(errors).toHaveBeenCalled();
  } finally { fail.mockRestore(); errors.mockRestore(); }
});
it('removes a sent draft if writing its tombstone hits quota', () => {
  const key = COMPOSE_PREFIX + 'thr_tombstone', set = Storage.prototype.setItem;
  writeDraft('thr_tombstone', () => ({ text:'Sent', files:[] }));
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const fail = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, k, value) { if (k === key) throw new Error('QuotaExceeded'); return set.call(this, k, value); });
  try { writeDraft('thr_tombstone', () => ({ text:'', files:[] })); expect(localStorage.getItem(key)).toBeNull(); expect(errors).toHaveBeenCalled(); }
  finally { fail.mockRestore(); errors.mockRestore(); }
});
it('expires old tombstones and caps stored records, evicting empty records first', () => {
  const record = (text: string, updatedAt: number) => JSON.stringify({ draft:{ text, files:[] }, rev:1, updatedAt });
  const now = Date.now();
  localStorage.setItem(COMPOSE_PREFIX + 'thr_expired', record('', now - 86400001));
  for (let i=0; i<49; i++) localStorage.setItem(COMPOSE_PREFIX + `thr_cap_${i}`, record(`Draft ${i}`, now));
  localStorage.setItem(COMPOSE_PREFIX + 'thr_empty_cap', record('', now));
  writeDraft('thr_cap_new', () => ({ text:'New', files:[] }));
  expect(localStorage.getItem(COMPOSE_PREFIX + 'thr_expired')).toBeNull();
  expect(localStorage.getItem(COMPOSE_PREFIX + 'thr_empty_cap')).toBeNull();
  expect(localStorage.getItem(COMPOSE_PREFIX + 'thr_cap_0')).not.toBeNull();
  expect(Array.from({ length:localStorage.length }, (_, i) => localStorage.key(i)).filter(key => key?.startsWith(COMPOSE_PREFIX))).toHaveLength(50);
});

it('evicts settings-only records before a real draft when enforcing the cap', () => {
  const now = Date.now();
  localStorage.setItem(COMPOSE_PREFIX + 'thr_real', JSON.stringify({ draft:{ text:'Keep me', files:[] }, rev:1, updatedAt:now - 1000 }));
  for (let i=0; i<50; i++) localStorage.setItem(COMPOSE_PREFIX + `thr_setting_${i}`, JSON.stringify({ draft:{ text:'', files:[], permissionMode:'full' }, rev:1, updatedAt:now }));
  writeDraft('thr_setting_new', () => ({ text:'', files:[], permissionMode:'full' }));
  expect(localStorage.getItem(COMPOSE_PREFIX + 'thr_real')).toContain('Keep me');
  expect(Array.from({ length:localStorage.length }, (_, i) => localStorage.key(i)).filter(key => key?.startsWith(COMPOSE_PREFIX))).toHaveLength(50);
});
