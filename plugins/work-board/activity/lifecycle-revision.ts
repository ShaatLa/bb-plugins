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

/**
 * The generation of a thread's explicit activity focus (a claim or a stop). It advances on every successful claim or stop write, so an attribution computed from a claim read earlier is
 * recognised as stale when it is checked again right before the slot count is computed.
 */
const focuses = new WeakMap<object, Map<string, number>>();

export function focusRevision(host: object, threadId: string): number {
  return focuses.get(host)?.get(threadId) ?? 0;
}

export function advanceFocusRevision(host: object, threadId: string): void {
  let revisions = focuses.get(host);
  if (!revisions) focuses.set(host, revisions = new Map());
  revisions.set(threadId, (revisions.get(threadId) ?? 0) + 1);
}
