import type { Ancestry } from "./ancestry";
import type { DeployRun, GithubClient } from "./github";

const HOUR = 3_600_000;
// Ranges that start within this span of a grid line share one slice from that line to their end; waits of different ages overlap there.
const GRID = 6 * HOUR, SHARED_SPAN = 12 * HOUR;
const second = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
type Slice = { runs: DeployRun[]; overflow: boolean; readAt: string };
export type RunEvent = "push" | "workflow_dispatch";
export type PushRunPage = { total: number; runs: DeployRun[]; readAt: string };
const older = (left: string, right: string) => (left < right ? left : right);

/**
 * The slice that answers a wait's range [lo, hi] (ms, whole seconds): from the grid line at or before `lo` when the range is recent,
 * so waits whose ranges start at different times still ask for the same slice; the range itself when it is long (a catch-up).
 */
export function sliceFor(lo: number, hi: number): [number, number] {
  const start = Math.floor(lo / GRID) * GRID;
  return hi - start < SHARED_SPAN ? [start, hi] : [lo, hi];
}

/**
 * The GitHub reads of one sweep, shared by its waits: a run listing is read once per slice and answered to each wait for
 * its own bounds; a run's status once per run. A read that failed is kept as the failure for the rest of the sweep, never as an empty
 * result, so waits neither retry it one by one nor mistake it for "no runs".
 */
export function createRunShare(client: GithubClient, ancestry: Ancestry, chain: (repository: string, branch: string) => readonly string[]) {
  const slices = new Map<string, Promise<Slice>>();
  // Complete slices already read, by repository and branch: a dense range a wait splits is answered from the one read of its whole.
  const complete = new Map<string, { lo: number; hi: number; value: Slice }[]>();
  const statuses = new Map<string, Promise<{ run: DeployRun; readAt: string }>>();
  const iso = () => new Date().toISOString();

  function slice(event: RunEvent, repository: string, branch: string, lo: number, hi: number): Promise<Slice> {
    const id = `${event}\0${repository}\0${branch}\0${lo}\0${hi}`;
    let value = slices.get(id);
    if (!value) {
      value = readSlice(event, repository, branch, lo, hi, 0);
      slices.set(id, value);
      const group = `${event}\0${repository}\0${branch}`;
      void value.then((read) => { if (!read.overflow) complete.set(group, [...(complete.get(group) ?? []), { lo, hi, value: read }]); }, () => {});
    }
    return value;
  }
  /** Every run created in lo..hi: all pages of it, splitting a range GitHub cannot list whole. Never a partial answer. */
  async function readSlice(event: RunEvent, repository: string, branch: string, lo: number, hi: number, attempt: number): Promise<Slice> {
    const range = `${second(lo)}..${second(hi)}`, readAt = iso();
    const list = event === "push" ? client.pushRuns! : client.dispatchRuns!;
    const first = await list(repository, branch, range, 1);
    if (first.total <= 100) return { runs: first.runs, overflow: false, readAt };
    if (first.total > 1000) {
      // shortcut: more than 1,000 runs created in one second cannot be listed; that slice is reported as overflowing.
      if (hi - lo < 1000) return { runs: [], overflow: true, readAt };
      const middle = Math.floor((lo + hi) / 2000) * 1000;
      const left = await slice(event, repository, branch, lo, middle), right = await slice(event, repository, branch, middle + 1000, hi);
      return { runs: [...left.runs, ...right.runs], overflow: left.overflow || right.overflow, readAt: older(left.readAt, right.readAt) };
    }
    const runs = [...first.runs];
    let changed = false;
    for (let page = 2; page <= Math.ceil(first.total / 100) && !changed; page++) {
      const next = await list(repository, branch, range, page);
      // Pages shift while the total changes, so a read whose total moved proves nothing.
      if (next.total !== first.total) changed = true;
      else runs.push(...next.runs);
    }
    if (!changed && runs.length === first.total) return { runs, overflow: false, readAt };
    if (attempt >= 2) throw new Error("GitHub run listing kept changing while it was read");
    return readSlice(event, repository, branch, lo, hi, attempt + 1);
  }

  return {
    /** The client's listing of one event's runs for one wait's range and page, answered from one complete shared slice with when it was read. */
    async runs(event: RunEvent, repository: string, branch: string, range: string, page: number): Promise<PushRunPage> {
      const [lo, hi] = range.split("..").map((value) => Date.parse(value)) as [number, number];
      const read = complete.get(`${event}\0${repository}\0${branch}`)?.find((entry) => entry.lo <= lo && entry.hi >= hi);
      const data = [read?.value ?? await slice(event, repository, branch, ...sliceFor(lo, hi))];
      const readAt = data.map((value) => value.readAt).reduce(older, iso());
      if (data.some((value) => value.overflow)) return { total: 1001, runs: [], readAt };
      const within = new Map<number, DeployRun>();
      for (const value of data) for (const run of value.runs) {
        const created = Date.parse(run.createdAt);
        if (created >= lo && created < hi + 1000) within.set(run.id, run);
      }
      const all = [...within.values()].sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt) || right.id - left.id);
      return { total: all.length, runs: page > 10 ? [] : all.slice((page - 1) * 100, page * 100), readAt };
    },
    /** A run's status, read once per sweep, with when it was read. */
    run(repository: string, id: number) {
      const key = `${repository}#${id}`;
      let value = statuses.get(key);
      if (!value) {
        const readAt = iso();
        statuses.set(key, value = client.workflowRunById!(repository, id).then((run) => ({ run, readAt })));
      }
      return value;
    },
    /** Whether `head` contains the merge, with this wait's compare budget; undefined when it ran out. `read` bounds each GitHub read. */
    contains(repository: string, branch: string, merge: string, head: string, charge: () => boolean, read: <T>(read: () => Promise<T>) => Promise<T>) {
      return ancestry.contains(repository, chain(repository, branch), merge, head, { charge, compare: (base, other) => read(() => client.compareStatus!(repository, base, other)) });
    },
  };
}
export type RunShare = ReturnType<typeof createRunShare>;
