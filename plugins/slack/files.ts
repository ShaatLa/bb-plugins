import { credential, redact, type SlackFile } from "./routing";
import type { Slack } from "./slack";

export const maxFile = 10 * 1024 * 1024;
export const maxFiles = 5;
export type FileResult = { file: SlackFile; bytes?: Uint8Array; reason?: string; transient?: boolean };

// URLs from Slack messages are untrusted; the token may only go to these file hosts.
export function slackFileUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port &&
      ["files.slack.com", "files-origin.slack.com"].includes(url.hostname);
  } catch { return false; }
}

export async function download(api: Slack, file: SlackFile, index: number): Promise<FileResult> {
  if (index >= maxFiles) return { file, reason: "File count limit (5)" };
  if (file.deleted) return { file, reason: "File deleted" };
  if (file.size !== null && file.size > maxFile) return { file, reason: "File exceeds 10 MiB" };
  if (!slackFileUrl(file.url)) return { file, reason: "File unavailable or external URL" };
  try {
    const response = await api.download(file.url);
    if (!response.ok || !response.body) return { file, reason: (response.status === 403 || (response.status >= 300 && response.status < 400)) ? "Missing files:read or access denied" : `Download failed (${response.status})`, transient: response.status === 429 || response.status >= 500 };
    const declared = Number(response.headers.get("content-length"));
    if (declared > maxFile) { await response.body.cancel(); return { file, reason: "File exceeds 10 MiB" }; }
    const reader = response.body.getReader(), chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxFile) { await reader.cancel(); return { file, reason: "File exceeds 10 MiB" }; }
      chunks.push(value);
    }
    return { file, bytes: Buffer.concat(chunks, size) };
  } catch { return { file, reason: "Download failed", transient: true }; }
}

export function storedFiles(value: string): SlackFile[] {
  try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
}

export function textContents(bytes: Uint8Array) {
  let text: string;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) text = new TextDecoder("utf-16le", { fatal: true }).decode(bytes);
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) text = new TextDecoder("utf-16be", { fatal: true }).decode(bytes);
  else {
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { text = new TextDecoder("windows-1251", { fatal: true }).decode(bytes); }
  }
  // Embedded NULs can hide credentials in unknown or unmarked encodings.
  if (text.includes("\0")) throw new Error("Unreadable text encoding");
  return { text: redact(text), filtered: credential(text) };
}

export async function extracted(bytes: Uint8Array, mime: string) {
  if (mime === "application/pdf") {
    const [pdfjs, worker] = await Promise.all([
      import("pdfjs-dist/legacy/build/pdf.mjs"), import("pdfjs-dist/legacy/build/pdf.worker.mjs"),
    ]);
    // PDF.js normally loads its worker by a relative URL, which is absent from the bundled plugin.
    // Supply the bundled handler only while the synchronous worker setup starts.
    const global = globalThis as typeof globalThis & { pdfjsWorker?: unknown };
    const previous = global.pdfjsWorker;
    let loading: ReturnType<typeof pdfjs.getDocument>;
    try {
      global.pdfjsWorker = worker;
      loading = pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true });
    } finally {
      if (previous === undefined) delete global.pdfjsWorker;
      else global.pdfjsWorker = previous;
    }
    const doc = await loading.promise;
    try {
      const pages: string[] = [];
      for (let n = 1; n <= doc.numPages; n++) {
        const page = await doc.getPage(n);
        const content = await page.getTextContent();
        pages.push(content.items.map(item => "str" in item ? item.str : "").join(" "));
      }
      const text = pages.join("\n");
      return { text: redact(text), filtered: credential(text) };
    } finally { await doc.destroy(); }
  }
  if (mime.startsWith("text/") || ["application/json", "application/xml", "application/javascript"].includes(mime)) return textContents(bytes);
  // Slack names many text formats application/*, such as YAML and shell scripts.
  if (mime.startsWith("application/") && !bytes.includes(0)) {
    try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { return null; }
    return textContents(bytes);
  }
  return null;
}
