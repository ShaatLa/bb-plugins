import type { BbPluginApi } from "@get-bb/plugin-sdk";

// The end of a PR message, apart from its sender and recipient: a module of its own, so the dispatch gate reads it without an import cycle.
export const prEventMarker = (deliveryId: string, attempt: number) => `<!-- work-board-pr-event:${deliveryId}:${attempt} -->`;
/** The delivery a text is the PR message of: its marker is at the very end, so another notice added after it makes it something else. */
export const prEventDelivery = (text: string) => /<!-- work-board-pr-event:([^\s:]+):\d+ -->\s*$/.exec(text)?.[1] ?? null;
/** The deliveries of a turn that carries only PR messages, null for any other turn. Such a turn is no sign that a wait is over: an event pause stays. */
export function prTurn(messages: readonly { texts: readonly string[]; originPluginId: string | null }[], pluginId: string): string[] | null {
  const ids = messages.flatMap((message) => (message.originPluginId === pluginId ? prEventDelivery(message.texts.join("\n")) ?? [] : []));
  return ids.length === messages.length ? ids : null;
}
/** The card whose session a PR message went to. */
export const prDeliveryTask = (db: ReturnType<BbPluginApi["storage"]["database"]>, deliveryId: string): string | null =>
  db.prepare<[string], { task_id: string }>("SELECT task_id FROM pr_event_deliveries WHERE id=? AND role='session'").get(deliveryId)?.task_id ?? null;
