import { useState } from "react";
import { useTasksQuery } from "../../shell/data";
import { diffPacks, isOutside, type ContextPack } from "../../context-pack/contract";

type Tree = { dirs: Map<string, Tree>; files: ContextPack["files"] };
export function makeTree(pack: ContextPack): Tree {
  const root: Tree = { dirs: new Map(), files: [] };
  for (const file of [...pack.files].sort((a, b) => a.path.localeCompare(b.path))) {
    const parts = file.path.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
      node = node.dirs.get(part)!;
    }
    node.files.push(file);
  }
  return root;
}
export function Folder({ tree, pack }: { tree: Tree; pack: ContextPack }) {
  return <ul className="pl-4" style={{ paddingInlineStart: "1rem" }}>{[...tree.dirs.entries()].map(([name, child]) => <li key={name}>{name}/<Folder tree={child} pack={pack} /></li>)}{tree.files.map(file => <li key={file.path}>{file.path.split("/").at(-1)} <span>({file.mode})</span><ul className="pl-4" style={{ paddingInlineStart: "1rem" }}>{file.contracts.map(contract => <li key={contract.name}>{contract.name}<ul className="pl-4" style={{ paddingInlineStart: "1rem" }}>{contract.consumers.map(consumer => <li key={`${consumer.path}:${consumer.line}`} className={isOutside(pack, consumer.path) ? "font-semibold text-warning" : ""}>used by → {consumer.path}:{consumer.line}{isOutside(pack, consumer.path) ? " (outside scope)" : ""}</li>)}</ul></li>)}</ul></li>)}</ul>;
}
export function ContextPackSection({ taskId }: { taskId: string }) {
  const [selected, setSelected] = useState<number | null>(null);
  const query = useTasksQuery(async rpc => rpc.call("listContextPacks", { taskId }), ["tasks:changed"], [taskId], { relevantTaskIds: [taskId] });
  const versions = query.data?.versions ?? [];
  const selectedMeta = versions.find(v => v.version === selected) ?? versions.at(-1);
  const version = selectedMeta?.version;
  const detail = useTasksQuery(async rpc => {
    if (version === undefined) return null;
    const [current, previous] = await Promise.all([
      rpc.call("getContextPack", { taskId, version }),
      version > 1 ? rpc.call("getContextPack", { taskId, version: version - 1 }) : Promise.resolve({ contextPack: null }),
    ]);
    return { current: current.contextPack, previous: previous.contextPack };
  }, ["tasks:changed"], [taskId, version], { enabled: version !== undefined, relevantTaskIds: [taskId] });
  const candidate = detail.data?.current ?? null;
  const item = candidate?.version === version ? candidate : null;
  const totals = selectedMeta?.counts;
  const diff = item && diffPacks(detail.data?.previous?.pack ?? null, item.pack);
  // A card with no saved pack shows no section.
  if (query.data && !selectedMeta && !query.error) return null;
  return <section aria-label="Context Pack" className="my-4 rounded-lg border p-3">
    {query.error || detail.error ? <p role="alert">{query.error || detail.error}</p> : !query.data || !selectedMeta ? <p role="status">Loading Context Pack…</p> : <>
      <div className="flex flex-wrap gap-2 text-sm"><strong>Context Pack</strong><span>v{selectedMeta.version} · <time dateTime={selectedMeta.createdAt}>{new Date(selectedMeta.createdAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</time> · {selectedMeta.author.name}</span><span>{totals!.files} files · {totals!.contracts} contracts · {totals!.consumers} consumers · {totals!.outsideConsumers} outside scope</span><span>{diff ? `+${diff.added} −${diff.removed} ~${diff.changed}` : version === 1 ? "First version" : "Loading changes…"}</span><label>Version <select aria-label="Context Pack version" value={selectedMeta.version} onChange={event => setSelected(Number(event.target.value))}>{versions.map(v => <option value={v.version} key={v.version}>v{v.version}</option>)}</select></label></div>
      <details><summary>Show Context Pack</summary>{!item ? <p role="status">Loading Context Pack version…</p> : <><Folder tree={makeTree(item.pack)} pack={item.pack} /><h4>UI components</h4><ul>{item.pack.uiComponents.map(x => <li key={x}>{x}</li>)}</ul><details><summary>Sources</summary><ul>{item.pack.sources.map(x => <li key={x}>{x}</li>)}</ul></details></>}</details>
    </>}
  </section>;
}
