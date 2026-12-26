import { z } from "zod";

export const channelId = z.string().regex(/^[CG][A-Z0-9]+$/);
const timestamp = z.string().regex(/^\d+\.\d+$/);
const message = z.object({
  type: z.literal("message"),
  user: z.string().regex(/^[UW][A-Z0-9]+$/),
  text: z.string().trim().min(1),
  ts: timestamp,
  thread_ts: timestamp.optional(),
  subtype: z.enum(["file_share", "thread_broadcast"]).optional(),
  bot_id: z.never().optional(),
  bot_profile: z.never().optional(),
  app_id: z.never().optional(),
});
export function humanMessage(raw: unknown, self: string) {
  const parsed = message.safeParse(raw);
  if (!parsed.success || parsed.data.user === self) return;
  const { text, user, ts, thread_ts } = parsed.data;
  return { text: text.slice(0, 8000), user, ts, root: thread_ts ?? ts };
}

export function credential(text: string) {
  return /(?:\b(?:xox[abprs]-|xapp-|gh[pousr]_|github_pat_|sk-(?:proj-)?)[\w-]{10,}|-----BEGIN [\w ]*PRIVATE KEY-----|\bAKIA[A-Z0-9]{16}|\b(?:api[_-]?key|password|token|authorization)\s*[:=]\s*\S+)/i.test(
    text,
  );
}
