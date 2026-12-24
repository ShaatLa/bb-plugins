import { z } from "zod";
import { prEventDelivery } from "../git-sync/marker";

export const dispatchMarker = (taskId: string) => `<!-- work-board-task:${taskId} -->`;
const textInput = z.object({ type: z.literal("text"), text: z.string() });
const requestSchema = z.object({ requestId: z.string(), input: z.array(z.unknown()), inputGroups: z.array(z.array(z.unknown())).optional() });

/** Only an explicit dispatch header or a PR message (by its delivery) establishes focus; ordinary key mentions do not. */
export function dispatchedTask(data: unknown, requestId: string, deliveryTask: (deliveryId: string) => string | null = () => null): string | null {
  const parsed = requestSchema.safeParse(data);
  if (!parsed.success || parsed.data.requestId !== requestId) return null;
  const groups = parsed.data.inputGroups ?? [parsed.data.input];
  const ids = groups.map((group) => {
    const texts = group.map((item) => textInput.safeParse(item)).filter((item) => item.success).map((item) => item.data!.text).filter((text) => text.trim());
    if (texts.length !== 1) return null;
    // The dispatch marker follows bb's optional "[bb message from plugin:…]" origin line.
    const header = texts[0]!.match(/^(?:\[bb message from plugin:[^\]\n]+\]\r?\n\r?\n)?<!-- work-board-task:([0-9A-Z]{26}) -->\r?\n/)?.[1];
    if (header) return header;
    const delivery = prEventDelivery(texts[0]!);
    return delivery === null ? null : deliveryTask(delivery);
  });
  return ids.length > 0 && ids.every((id) => id !== null && id === ids[0]) ? ids[0]! : null;
}
