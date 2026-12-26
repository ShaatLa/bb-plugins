import { prIdentity, type Overlap, type PrLink, type PrSnapshot } from "../shared/git-sync";

type Entry = { taskId: string; taskKey: string; link: PrLink; snapshot: PrSnapshot };
export function prepareOverlaps(entries: Entry[]) {
  // Shared snapshots must prepare file sets only once across task comparisons.
  const snapshots = new Map<PrSnapshot, Set<string>>();
  const prepared = entries.map(entry => {
    let paths = snapshots.get(entry.snapshot);
    if (!paths) {
      paths = new Set((entry.snapshot.files?.entries ?? []).flatMap(file => [file.filename, ...(file.previous_filename ? [file.previous_filename] : [])]));
      snapshots.set(entry.snapshot, paths);
    }
    return { ...entry, paths };
  });
  return (taskId: string): Overlap[] => {
  const results: Overlap[] = [];
  for (const left of prepared.filter(entry => entry.taskId === taskId)) for (const right of prepared) {
    if (right.taskId === taskId || left.link.repository !== right.link.repository || prIdentity(left.link) === prIdentity(right.link)) continue;
    const files = [...left.paths].filter(path => right.paths.has(path)).sort();
    if (files.length) results.push({ pr: { repository: left.link.repository, number: left.link.number }, otherTaskKey: right.taskKey, otherPr: { repository: right.link.repository, number: right.link.number }, files });
  }
  return results;
  };
}

export function evaluateOverlaps(entries: Entry[], taskId: string): Overlap[] {
  return prepareOverlaps(entries)(taskId);
}
