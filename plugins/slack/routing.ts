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

export type Intent = "task" | "question" | "clarify" | "ignore";
export function intent(raw: string, followup: boolean, bot: string): Intent {
  const s = raw
    .toLowerCase()
    .replaceAll("<@" + bot.toLowerCase() + ">", "")
    .trim();
  if (!s || /^(?:<@[uw][a-z0-9]+>|[\p{L}-]+,\s+(?:ты|вы|у тебя|можешь|можете|did you|can you|have you)\s)/u.test(s))
    return "ignore";
  const text = s
    .replace(/,?\s*пожалуйста,?\s+/gu, " ")
    .replace(/,\s+/gu, " ")
    .trim()
    .replace(/^(?:(?:всем привет|привет|коллеги|пожалуйста|спасибо|hi|hello|thanks|thank you|please)[,!\s.]+)+/u, "")
    .trim();
  if (
    !text ||
    /^(?:спасибо|спс|понял[аи]?|ок(?:ей)?|хорошо|нашла?|привет|thanks|thank you|ok|got it|👍)[!.\s]*$/u.test(text)
  )
    return "ignore";
  if (/(?:не (?:надо|нужно|стоит|созда|завод|дела)|don['’]t |do not |no need )/u.test(text)) return "ignore";
  const lead = text.replace(
    /^(?:тогда |давайте |давай |(?:вы )?можете(?: ли)? |можно (?:ли )?|(?:can|could|would) you (?:please )?|please )+/u,
    "",
  );
  if (
    /^(?:(?:создай(?:те)?|завед(?:и|ите)|оформ(?:и|ите)|постав(?:ь|ьте)|добав(?:ь|ьте))\s+.{0,48}(?:задач|тикет|карточ|баг)|(?:open|create|file|make|raise|log)\s+.{0,40}(?:task|ticket|issue|bug)|(?:задача|task|bug|баг)\s*[:—-]|(?:исправ(?:ь|ьте)|поправ(?:ь|ьте)|почин(?:и|ите)|сделай(?:те)?|добав(?:ь|ьте)|реализуй(?:те)?|убер(?:и|ите)|fix|implement|add|remove|please fix)\s+)/u.test(
      lead,
    )
  )
    return "task";
  if (
    lead !== text &&
    /^(?:исправить|починить|добавить|сделать|поправить|создать задачу|завести задачу|оформить задачу)\s/u.test(lead)
  )
    return "task";
  if (/^(?:ты |вы |did you |have you |are you |@)/u.test(text)) return "ignore";
  if (
    /[?？]|^(?:подскажите|почему|где|как|когда|сколько|зачем|кто|что|какой|есть ли|можно ли|where|why|when|how|what|which|who|does|is there)\s/u.test(
      text,
    )
  )
    return "question";
  if (
    /(?:было бы|хотелось бы|хорошо бы|может стоит|надо |нужно |не работает|не открывается|ошибк|сломал|падает|would be|wish |should |we need|broken|doesn['’]t work|crashes)/u.test(
      text,
    )
  )
    return "clarify";
  if (followup && /^(?:а (?:в|на|для|если)|и (?:в|на|для)|what about|and (?:on|for|in)) /u.test(text)) return "question";
  return "ignore";
}
