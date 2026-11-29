import { useSyncExternalStore } from "react";
import { errorMessage } from "../shared/errors.js";

/**
 * The drafts of an autosaving editor, kept outside React so that leaving the settings page neither drops them nor stops
 * their write: the store lives as long as the plugin's UI bundle, the view only reads and edits it. The rules live here:
 * one write at a time, one coalesced follow-up that reads the drafts as they are when it starts, and a write clears only
 * what it sent while it is still the draft's value.
 */
export type Failure = { error: string; retry: () => void };
export type StoreState<D> = { drafts: D; saving: boolean; saved: boolean; failures: Partial<Record<string, Failure>> };

type Config<D, X> = {
  empty: D;
  /**
   * Whether `drafts` hold anything not saved yet; an invalid or failed draft counts. A draft is judged against what the
   * server holds or will hold: `known` (the values the last writes sent) where it has one, else the stored value.
   */
  unsaved: (drafts: D, deps: X, known: D) => boolean;
  /** What a write would carry now (the drafts that differ and can be sent), or null when nothing is due. */
  plan: (drafts: D, deps: X, known: D) => D | null;
  /** `known` with the values `written` carries. */
  merge: (known: D, written: D) => D;
  /** `known` without what the stored values have caught up with or superseded; it never reads a render. */
  reconcile: (known: D, deps: X) => D;
  /** Writes what `plan` returned. Rejects when refused. */
  send: (written: D, deps: X) => Promise<void>;
  /** `current` without what a write of `written` saved; a draft edited meanwhile stays. */
  settle: (current: D, written: D) => D;
};

// Closing the window cannot wait for an asynchronous write: ask the browser to confirm while anything is unsaved, and
// send the drafts when the page is hidden, as a best effort only. Armed only while some store has something pending.
const live = new Set<DraftStore<any, any>>();
const confirmLeaving = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
const sendWhenHidden = () => { if (document.visibilityState === "hidden") live.forEach((store) => store.flush()); };
let armed = false;
function syncGuards(store: DraftStore<any, any>, pending: boolean) {
  if (pending) live.add(store); else live.delete(store);
  if (typeof window === "undefined" || armed === live.size > 0) return;
  armed = live.size > 0;
  const toggle = armed ? "addEventListener" : "removeEventListener";
  window[toggle]("beforeunload", confirmLeaving);
  document[toggle]("visibilitychange", sendWhenHidden);
}

export class DraftStore<D, X extends object> {
  state: StoreState<D>;
  /** What the mounted view knows (the rpc client, the stored values); the last mount's stays after it unmounts. */
  deps = {} as X;
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private tail: Promise<unknown> = Promise.resolve();
  private jobs = 0;
  private queued = false;
  /**
   * The store's own baseline: the values its writes sent (in flight or confirmed). A stored value that only a render
   * refreshes can be stale, e.g. when the view is gone, so a revert to it is judged against this instead.
   */
  private known: D;

  constructor(private config: Config<D, X>) {
    this.state = { drafts: config.empty, saving: false, saved: false, failures: {} };
    this.known = config.empty;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  getState = () => this.state;
  private set(patch: Partial<StoreState<D>>) {
    this.state = { ...this.state, ...patch };
    syncGuards(this, this.pending);
    this.listeners.forEach((listener) => listener());
  }
  /** Whether anything is unsaved or being written. */
  get pending() { return this.jobs > 0 || this.config.unsaved(this.state.drafts, this.deps, this.known); }

  /** Edits the drafts; with `delay`, they are saved that long after the last edit. */
  edit(change: (drafts: D) => D, delay?: number) {
    this.set({ drafts: change(this.state.drafts) });
    clearTimeout(this.timer);
    if (delay !== undefined) this.timer = setTimeout(() => this.flush(), delay);
  }
  /** Sends the drafts now, after the write in flight; any number of calls before it starts make one write. */
  flush = () => {
    clearTimeout(this.timer);
    if (this.queued) return;
    // Nothing unsaved is nothing to retry: a failure left from drafts that were put back goes.
    if (!this.config.unsaved(this.state.drafts, this.deps, this.known)) return this.dropFailure("drafts");
    this.queued = true;
    void this.exclusive("drafts", async () => {
      this.queued = false;
      const written = this.config.plan(this.state.drafts, this.deps, this.known);
      if (!written) {
        return false; // Nothing was due (a draft that cannot be sent): the failure stays.
      }
      const before = this.known;
      this.known = this.config.merge(before, written);
      try {
        await this.config.send(written, this.deps);
      } catch (failure) {
        this.known = before; // refused: the server does not hold it
        throw failure;
      }
      this.known = this.config.reconcile(this.known, this.deps);
      this.set({ drafts: this.config.settle(this.state.drafts, written) });
    }, this.flush);
  };
  /** Runs `job` after the writes before it. A throw is its `key`'s failure with Retry until a job of that key succeeds; `false` means nothing was written. */
  exclusive(key: string, job: () => Promise<boolean | void>, retry: () => void): Promise<boolean> {
    this.jobs++;
    this.set({ saving: true });
    const run = this.tail.then(async () => {
      try {
        const wrote = await job();
        if (wrote !== false) {
          this.dropFailure(key);
          this.set({ saved: true });
        }
        return wrote !== false;
      } catch (failure) {
        this.set({ failures: { ...this.state.failures, [key]: { error: errorMessage(failure), retry } } });
        return false;
      } finally {
        this.jobs--;
        this.set({ saving: this.jobs > 0 });
      }
    });
    this.tail = run;
    return run;
  }
  /** Drops what the stored values have caught up with or superseded; call it after refreshing them. */
  reconcile() { this.known = this.config.reconcile(this.known, this.deps); }
  private dropFailure(key: string) {
    if (!this.state.failures[key]) return;
    const { [key]: _fixed, ...failures } = this.state.failures;
    this.set({ failures });
  }
  /** The view left: whatever is pending is sent now, and keeps being sent with no view mounted. */
  leave() { this.flush(); }
  /** Drops every draft and failure. */
  discard() {
    clearTimeout(this.timer);
    this.set({ drafts: this.config.empty, failures: {} });
    // The writes that were confirmed stay confirmed: the baseline is not a draft.
  }
  /** A new mount starts without the last "Saved". */
  attach() { if (this.state.saved) this.set({ saved: false }); }
}

export const useDraftStore = <D, X extends object>(store: DraftStore<D, X>) => useSyncExternalStore(store.subscribe, store.getState);

const stores = new Map<string, DraftStore<any, any>>();
/** The store of one editor of one project; it is created once and outlives its view. */
export function draftStore<D, X extends object>(editor: string, projectId: string, create: () => DraftStore<D, X>): DraftStore<D, X> {
  const key = `${editor}:${projectId}`;
  let store = stores.get(key);
  if (!store) stores.set(key, store = create());
  return store;
}
/** Test hook: forgets every store, as a reload of the app does. */
export function resetDraftStores() {
  stores.forEach((store) => { store.discard(); syncGuards(store, false); });
  stores.clear();
}
