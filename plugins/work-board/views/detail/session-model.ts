import { useEffect, useState, useSyncExternalStore } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";

type Sdk = ReturnType<typeof useSdk>;

const MAX_CONCURRENT = 4;
export const MODEL_TTL_MS = 60_000;

interface Entry {
  /** The model and reasoning level as the session reports them; null when the read failed or the session has none. */
  label: string | null;
  at: number;
  /** The generation of the row's status the read was started for. */
  gen: number;
}

/** What a visible row wants now: the status its model should be read for, and which change of status that is. */
interface Want { sdk: Sdk; status: string; gen: number }

/**
 * The model of the sessions on one open card, read through the SDK for visible rows only: at most four reads at once,
 * one per session at a time, a result reused until the row's status changes or a minute passes. A row that stops
 * being visible gives up its read, queued or running, at once; every read is aborted (late answers ignored) when
 * the card closes.
 */
export class SessionModelStore {
  private entries = new Map<string, Entry>();
  /** The visible rows, with the status each one last asked for. */
  private wanted = new Map<string, Want>();
  /** Every change of a row's status counts: returning to an earlier status is a new generation, so an answer read before the change cannot vouch for it. */
  private seen = new Map<string, { status: string; gen: number }>();
  private queue: string[] = [];
  private running = new Map<string, AbortController>();
  private listeners = new Set<() => void>();
  private version = 0;

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => void this.listeners.delete(listener); };
  getVersion = () => this.version;
  label(threadId: string): string | null { return this.entries.get(threadId)?.label ?? null; }

  /** A visible row's current status. Reads its model unless a fresh result for that status exists; a read already queued or running is not doubled, and runs again afterwards if the status moved on. */
  request(sdk: Sdk, threadId: string, status: string): void {
    const last = this.seen.get(threadId);
    const gen = !last ? 0 : last.status === status ? last.gen : last.gen + 1;
    this.seen.set(threadId, { status, gen });
    this.wanted.set(threadId, { sdk, status, gen });
    this.schedule(threadId);
  }

  /** The row is no longer visible: its queued read is dropped and its running read aborted, freeing the slot for a visible row. */
  release(threadId: string): void {
    this.wanted.delete(threadId);
    this.queue = this.queue.filter((id) => id !== threadId);
    const controller = this.running.get(threadId);
    if (!controller) return;
    this.running.delete(threadId);
    controller.abort();
    // After the rest of this commit's rows have left too: a slot freed one row at a time would start reads for rows about to be released.
    queueMicrotask(() => this.pump());
  }

  dispose(): void {
    this.wanted.clear();
    this.queue = [];
    for (const controller of this.running.values()) controller.abort();
    this.running.clear();
  }

  private schedule(threadId: string): void {
    const want = this.wanted.get(threadId);
    if (!want || this.running.has(threadId) || this.queue.includes(threadId)) return;
    const known = this.entries.get(threadId);
    if (known && known.gen === want.gen && Date.now() - known.at < MODEL_TTL_MS) return;
    this.queue.push(threadId);
    this.pump();
  }

  private pump(): void {
    while (this.running.size < MAX_CONCURRENT && this.queue.length) {
      const threadId = this.queue.shift()!;
      const want = this.wanted.get(threadId);
      if (want) void this.read(threadId, want);
    }
  }

  private async read(threadId: string, { sdk, gen }: Want): Promise<void> {
    const controller = new AbortController();
    this.running.set(threadId, controller);
    let label: string | null = null;
    try {
      const options = await sdk.threads.defaultExecutionOptions({ threadId, signal: controller.signal });
      if (options?.model) label = options.reasoningLevel ? `${options.model} · ${options.reasoningLevel}` : options.model;
    } catch {
      // Unreadable: the row keeps its stored label and the next status change or minute tries again.
    }
    if (controller.signal.aborted) return;
    this.running.delete(threadId);
    this.entries.set(threadId, { label, at: Date.now(), gen });
    this.version++;
    for (const listener of this.listeners) listener();
    this.schedule(threadId); // the status changed while this read ran, even if it is back where it started
    this.pump();
  }
}

/** One store per open card; its reads are aborted when the card closes. */
export function useSessionModelStore(): SessionModelStore {
  const [store] = useState(() => new SessionModelStore());
  useEffect(() => () => store.dispose(), [store]);
  return store;
}

/** The model label of a visible row, or null while unread or unreadable. Checks on every render of the row, so a new status or an expired minute is noticed on the next update; a fresh result makes that check free. */
export function useSessionModel(store: SessionModelStore, threadId: string, status: string): string | null {
  const sdk = useSdk();
  useSyncExternalStore(store.subscribe, store.getVersion);
  useEffect(() => { store.request(sdk, threadId, status); });
  useEffect(() => () => store.release(threadId), [store, threadId]);
  return store.label(threadId);
}
