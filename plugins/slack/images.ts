import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { posix, win32 } from "node:path";
import { maxFile, maxFiles } from "./files";
import { credential } from "./routing";
import { Slack, SlackError } from "./slack";

export type Image = { name: string; bytes: Uint8Array };

// Completion errors after which Slack published nothing for sure. Any other failure may have published.
const unpublished = new Set([
  "ratelimited", "missing_scope", "channel_not_found", "invalid_channel", "not_in_channel",
  "posting_to_channel_denied", "is_archived", "invalid_blocks", "msg_too_long", "file_not_found",
  "file_type_not_allowed", "blocked_file_type", "file_upload_quota_exceeded", "user_is_external_guest",
  "invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired", "no_permission",
  "slack_connect_file_upload_sharing_blocked",
]);
export const published = (error: unknown) => !(error instanceof SlackError && unpublished.has(error.code));
export function reason(error: unknown) {
  if (!(error instanceof SlackError)) return "Request to Slack failed";
  if (error.code === "slack_connect_file_upload_sharing_blocked")
    return "This Slack Connect channel does not allow file uploads, so answer with text only";
  return error.code === "missing_scope" ? "Slack app is missing files:write" : "Slack API: " + error.code;
}

// The content decides the type, not the file name.
function isImage(b: Uint8Array) {
  const at = (offset: number, text: string) => Buffer.from(b.subarray(offset, offset + text.length)).toString("latin1") === text;
  return at(0, "\x89PNG\r\n\x1a\n") || at(0, "\xff\xd8\xff") || at(0, "GIF87a") || at(0, "GIF89a") || (at(0, "RIFF") && at(8, "WEBP"));
}

async function folders(bb: BbPluginApi, threadId: string) {
  const roots: { hostId: string; rootPath: string }[] = [];
  const { environmentId } = await bb.sdk.threads.get({ threadId });
  if (environmentId) {
    const environment = await bb.sdk.environments.get({ environmentId });
    if (environment.path) roots.push({ hostId: environment.hostId, rootPath: environment.path });
  }
  const storage = await bb.sdk.threads.storageLocation({ threadId });
  roots.push({ hostId: storage.hostId, rootPath: storage.storageRootPath });
  return roots;
}

/** Read the images from the thread's own folders, or say why one is refused. */
export async function readImages(bb: BbPluginApi, threadId: string, paths: string[]): Promise<Image[] | string> {
  if (paths.length > maxFiles) return `At most ${maxFiles} images in one answer.`;
  const roots = await folders(bb, threadId).catch(() => null);
  if (!roots) return "Cannot find your working folder and thread storage.";
  const images: Image[] = [];
  for (const path of paths) {
    const name = path.split(/[\\/]/).at(-1)!.replace(/[\u0000-\u001f\u007f]/g, "_");
    // The path belongs to the answerer's host, which may not run this server's OS.
    if (!posix.isAbsolute(path) && !win32.isAbsolute(path)) return `${path}: give an absolute path.`;
    if (credential(name)) return "Credential-like file name blocked.";
    let file;
    // The host keeps the read inside the root, also through symlinks.
    for (const root of roots) {
      file = await bb.sdk.files.read({ ...root, path }).catch(() => undefined);
      if (file) break;
    }
    if (!file) return `${name}: cannot read it. The file must exist in your working folder or thread storage.`;
    const bytes = Buffer.from(file.content, file.contentEncoding);
    if (bytes.length > maxFile) return `${name}: the image exceeds 10 MiB.`;
    if (!isImage(bytes)) return `${name}: not a PNG, JPEG, GIF or WebP image.`;
    images.push({ name, bytes });
  }
  return images;
}

/** Upload without sharing: nothing shows in Slack until the upload is completed. */
export async function uploadImage(api: Slack, image: Image) {
  const target = (await api.call("files.getUploadURLExternal", { filename: image.name, length: image.bytes.length })) as {
    upload_url?: unknown;
    file_id?: unknown;
  };
  if (typeof target.upload_url !== "string" || typeof target.file_id !== "string") throw new SlackError("invalid_response");
  await api.upload(target.upload_url, image.bytes);
  return { id: target.file_id, title: image.name };
}

/** Share the uploaded files with the reply in one message. Made once: a repeat could post it twice. */
export async function shareImages(api: Slack, channel: string, root: string, text: string, files: { id: string; title: string }[]) {
  await api.call(
    "files.completeUploadExternal",
    {
      files,
      channel_id: channel,
      thread_ts: root,
      // A literal text element: no mrkdwn and no mentions.
      blocks: JSON.stringify([{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text }] }] }]),
    },
    { once: true },
  );
}
