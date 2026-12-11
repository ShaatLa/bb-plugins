/** Process-local generations: an event invalidates any host sample started before it. */
const hosts = new WeakMap<object, Map<string, number>>();

export function lifecycleRevision(host: object, threadId: string): number {
  return hosts.get(host)?.get(threadId) ?? 0;
}

export function advanceLifecycleRevision(host: object, threadId: string): void {
  let revisions = hosts.get(host);
  if (!revisions) hosts.set(host, revisions = new Map());
  revisions.set(threadId, (revisions.get(threadId) ?? 0) + 1);
}
