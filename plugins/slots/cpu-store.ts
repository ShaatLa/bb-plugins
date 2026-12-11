import { appendFile, mkdir, open, readdir, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { CPU_CURSOR, CPU_HOST_ID, CPU_MINUTE_MS, CPU_PAGE_MAX, CPU_RETENTION_MS, cpuRecordSchema, recordSpan, type CpuRecord } from "./cpu-series.js";

const DAY = 86_400_000;
const DAY_FILE = /^(\d{4}-\d\d-\d\d)\.jsonl$/;
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

export interface CpuPage { records: CpuRecord[]; next: string | null; skipped: number }

/**
 * Per-machine, per-UTC-day JSONL files under `<dir>/cpu/<hostId>/`. A record is one whole line written by one append, so a crash leaves at
 * most a torn last line, which is skipped on read and never joined to the next record. Lines are only ever appended, so a line's
 * position (`day#index`) is a stable cursor. Files older than seven days are deleted.
 */
export class CpuStore {
  private readonly root: string;
  /** Files whose tail was checked for a torn line since this process started. */
  private readonly tails = new Set<string>();
  constructor(dir: string) { this.root = join(dir, "cpu"); }
  private hostDir(hostId: string) {
    if (!CPU_HOST_ID.test(hostId)) throw new Error("Invalid machine id");
    return join(this.root, hostId);
  }
  async append(record: CpuRecord): Promise<void> {
    const parsed = cpuRecordSchema.parse(record);
    const dir = this.hostDir(parsed.hostId), file = join(dir, `${utcDay(parsed.t)}.jsonl`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    let prefix = "";
    if (!this.tails.has(file)) {
      const size = await stat(file).then(s => s.size, () => 0);
      if (size > 0) {
        const handle = await open(file, "r");
        try { const tail = Buffer.alloc(1); await handle.read(tail, 0, 1, size - 1); if (tail[0] !== 10) prefix = "\n"; } finally { await handle.close(); }
      }
      this.tails.add(file);
    }
    // A failed append may have left the JSON without its newline: check the tail again before the next one.
    try { await appendFile(file, `${prefix}${JSON.stringify(parsed)}\n`, { mode: 0o600 }); } catch (error) { this.tails.delete(file); throw error; }
  }
  /** Machines that have retained records. */
  async hosts(): Promise<string[]> {
    try { return (await readdir(this.root, { withFileTypes: true })).filter(e => e.isDirectory() && CPU_HOST_ID.test(e.name)).map(e => e.name).sort(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  }
  /**
   * Records of one machine whose window (or, with none, its minute) overlaps `[since, until]`, in write order, at most `limit` per page.
   * `after` is the cursor of the last record already read. Lines that are not a strict record count as `skipped`.
   */
  async read(hostId: string, query: { since: number; until: number; now: number; limit?: number; after?: string }): Promise<CpuPage> {
    const dir = this.hostDir(hostId), limit = Math.min(query.limit ?? CPU_PAGE_MAX, CPU_PAGE_MAX);
    const horizon = query.now - CPU_RETENTION_MS;
    const cursor = query.after === undefined ? undefined : CPU_CURSOR.exec(query.after);
    if (query.after !== undefined && !cursor) throw new Error("Invalid cursor");
    // A record's window can reach a little outside the day of its `t`.
    const first = utcDay(Math.max(query.since, horizon) - 2 * CPU_MINUTE_MS), last = utcDay(query.until + 2 * CPU_MINUTE_MS);
    let days: string[];
    try { days = (await readdir(dir)).flatMap(name => { const day = DAY_FILE.exec(name)?.[1]; return day && day >= first && day <= last && (!cursor || day >= cursor[1]) ? [day] : []; }).sort(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { records: [], next: null, skipped: 0 }; throw error; }
    const records: CpuRecord[] = [];
    let skipped = 0, next: string | null = null, lastKept = "";
    for (const day of days) {
      const lines = (await readFile(join(dir, `${day}.jsonl`), "utf8")).split("\n");
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        if (!line || (cursor && day === cursor[1] && index <= Number(cursor[2]))) continue;
        let record: CpuRecord;
        try { const parsed = cpuRecordSchema.safeParse(JSON.parse(line)); if (!parsed.success) { skipped++; continue; } record = parsed.data; }
        catch { skipped++; continue; }
        if (record.hostId !== hostId) { skipped++; continue; }
        const [from, to] = recordSpan(record);
        if (to < query.since || from > query.until || record.t + CPU_MINUTE_MS <= horizon) continue;
        if (records.length === limit) { next = lastKept; return { records, next, skipped }; }
        records.push(record); lastKept = `${day}#${index}`;
      }
    }
    return { records, next, skipped };
  }
  /** Deletes the day files that ended more than seven days ago; returns their names. */
  async prune(now: number): Promise<string[]> {
    const removed: string[] = [];
    for (const hostId of await this.hosts()) {
      const dir = this.hostDir(hostId);
      for (const name of await readdir(dir)) {
        const day = DAY_FILE.exec(name)?.[1];
        if (day && Date.parse(day) + DAY < now - CPU_RETENTION_MS) { await unlink(join(dir, name)); removed.push(`${hostId}/${name}`); this.tails.delete(join(dir, name)); }
      }
    }
    return removed;
  }
}
