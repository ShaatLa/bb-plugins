import { z } from "zod";

export const channelId = z.string().regex(/^[CG][A-Z0-9]+$/);
const timestamp = z.string().regex(/^\d+\.\d+$/);
const fileSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  mimetype: z.string().optional(),
  size: z.number().nonnegative().optional(),
  url_private_download: z.string().optional(),
  url_private: z.string().optional(),
  mode: z.string().optional(),
});
export type SlackFile = { id: string; name: string; mime: string; size: number | null; url: string; deleted: boolean };
function files(raw: unknown): SlackFile[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const parsed = fileSchema.safeParse(item);
    if (!parsed.success) return [];
    const f = parsed.data;
    return [{ id: f.id ?? "", name: redact(f.name || "file"), mime: redact(f.mimetype || "application/octet-stream"),
      size: f.size ?? null, url: f.url_private_download ?? f.url_private ?? "", deleted: f.mode === "tombstone" }];
  });
}
const fileNames = (list: SlackFile[]) => list.map((file) => file.name).join(", ");
const message = z.object({
  type: z.literal("message"),
  user: z.string().regex(/^[UW][A-Z0-9]+$/),
  text: z.string().optional(),
  files: z.array(z.unknown()).optional(),
  ts: timestamp,
  thread_ts: timestamp.optional(),
  subtype: z.enum(["file_share", "thread_broadcast"]).optional(),
  bot_id: z.never().optional(),
  bot_profile: z.never().optional(),
  app_id: z.never().optional(),
});
export function humanMessage(raw: unknown, self: string) {
  const parsed = message.safeParse(raw);
  // Slackbot posts without a bot_id.
  if (!parsed.success || parsed.data.user === self || parsed.data.user === "USLACKBOT") return;
  const { text, user, ts, thread_ts } = parsed.data;
  const attached = files(parsed.data.files);
  const shown = text?.trim() || fileNames(attached);
  if (!shown) return;
  return { text: shown.slice(0, 8000), user, ts, root: thread_ts ?? ts, files: attached };
}

const botPost = z.object({
  type: z.literal("message"),
  ts: timestamp,
  thread_ts: timestamp.optional(),
  subtype: z.enum(["bot_message", "file_share"]).optional(),
  user: z.string().optional(),
  bot_id: z.string().optional(),
  text: z.string().optional(),
  blocks: z.array(z.unknown()).optional(),
  attachments: z.array(z.unknown()).optional(),
  files: z.array(z.unknown()).optional(),
});
type Self = { bot: string; botId: string };
/** A top-level message of another bot, as an Alerts channel reads it. */
export function botMessage(raw: unknown, self: Self) {
  const parsed = botPost.safeParse(raw);
  if (!parsed.success) return;
  const { ts, thread_ts, subtype, user, bot_id, text, blocks, attachments } = parsed.data;
  if (!bot_id && subtype !== "bot_message") return;
  if (user === self.bot || bot_id === self.botId || (thread_ts && thread_ts !== ts)) return;
  const shown = lines([text, readable(blocks), ...(attachments ?? []).map(attachment)]);
  const attached = files(parsed.data.files);
  return { text: redact(shown.trim() || fileNames(attached)), user: user ?? bot_id ?? "bot", ts, root: ts, files: attached };
}

const str = (value: unknown) => (typeof value === "string" ? value : "");
const record = (value: unknown) => (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
const lines = (parts: unknown[]) => parts.map(str).filter((part) => part.trim()).join("\n");
// Buttons and other controls are not the message's text.
const control = /^(actions|button|input|overflow|checkboxes|radio_buttons|workflow_button|\w+picker|\w*select)$/;
const inline = ["rich_text_section", "rich_text_preformatted", "rich_text_quote"];

/** Every visible string of blocks and rich-text elements, in their order. Nothing is interpreted. */
function readable(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return lines(node.map(readable));
  if (!node || typeof node !== "object") return "";
  const n = record(node),
    type = str(n.type);
  if (control.test(type)) return "";
  if (inline.includes(type) && Array.isArray(n.elements)) return n.elements.map(readable).join("");
  switch (type) {
    case "text":
      return str(n.text);
    case "link":
      // As Slack writes one in a text, so that both are shown alike.
      return n.text ? "<" + str(n.url) + "|" + str(n.text).replaceAll("<", "&lt;").replaceAll(">", "&gt;") + ">" : str(n.url);
    case "user":
      return "@" + str(n.user_id);
    case "usergroup":
      return "@" + str(n.usergroup_id);
    case "channel":
      return "#" + str(n.channel_id);
    case "broadcast":
      return "@" + str(n.range);
    case "emoji":
      return ":" + str(n.name) + ":";
    case "date":
      return str(n.fallback) || new Date(Number(n.timestamp) * 1000 || 0).toISOString();
    default:
      // A layout's children are at rows[].items[].block; its fallback repeats them, so it is not read.
      return lines(
        [
          n.is_label_visible ? n.label : "",
          n.title,
          n.rich_text_title,
          n.subtitle,
          n.text,
          n.body,
          n.subtext,
          n.description,
          n.fields,
          n.elements,
          n.rows,
          n.items,
          n.block,
          n.child_blocks,
          n.accessory,
          n.alt_text,
        ].map(readable),
      );
  }
}

function attachment(raw: unknown) {
  const a = record(raw);
  const fields = Array.isArray(a.fields) ? a.fields.map(record) : [];
  const body = lines([
    a.pretext,
    a.author_name,
    a.title,
    a.title_link,
    a.text,
    ...fields.map((f) => [str(f.title), str(f.value)].filter(Boolean).join(": ")),
    readable(a.blocks),
    a.footer,
  ]);
  return body || str(a.fallback);
}

// To the END line, or to the end of the text without one.
const pem = String.raw`-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)`;
const value = [
  String.raw`\b(?:xox[abprs]-|xapp-|gh[pousr]_|github_pat_|sk-(?:proj-)?)[\w-]{10,}`,
  String.raw`\bAKIA[A-Z0-9]{16}`,
  String.raw`\b(?:api[_-]?key|password|token|authorization)\s*[:=]\s*(?:(?:bearer|basic|token)\s+)?\S+`,
].join("|");
export function credential(text: string) {
  return new RegExp(pem + "|" + value, "i").test(text);
}
export function redact(text: string) {
  // Whole key blocks first: "token: -----BEGIN …" would otherwise take the marker and leave the body.
  return [pem, value].reduce((left, rule) => left.replace(new RegExp(rule, "gi"), "[redacted]"), text);
}
