import { afterEach, expect, it, vi } from "vitest";
import { download, extracted, maxFile, slackFileUrl } from "./files";
import { fixture, identity, message } from "./fixture";
import { Slack } from "./slack";
import type { Row } from "./store";

const raw = (extra: object = {}) => ({ id: "FEXAMPLE", name: "report.txt", mimetype: "text/plain", size: 12,
  url_private_download: "https://files.slack.com/files-pri/example/report.txt", ...extra });
const file = { id: "FEXAMPLE", name: "report.txt", mime: "text/plain", size: 12,
  url: "https://files.slack.com/files-pri/example/report.txt", deleted: false };
afterEach(() => vi.unstubAllGlobals());

it("only sends the bot token to the permitted Slack file hosts and refuses redirects", async () => {
  const fetcher = vi.fn(async () => new Response("hello"));
  vi.stubGlobal("fetch", fetcher);
  const api = new Slack("bot-secret", "app-secret", new AbortController().signal);
  for (const url of ["http://files.slack.com/a", "https://files.slack.com.example.org/a", "https://evil.example/a",
    "https://files.slack.com:444/a", "https://user@files.slack.com/a"]) {
    expect(slackFileUrl(url)).toBe(false);
    expect((await download(api, { ...file, url }, 0)).reason).toContain("external");
  }
  expect(fetcher).not.toHaveBeenCalled();
  expect((await download(api, file, 0)).bytes).toBeDefined();
  expect(fetcher).toHaveBeenCalledWith(file.url, expect.objectContaining({ redirect: "manual", headers: { Authorization: "Bearer bot-secret" } }));
  expect((await download(api, { ...file, size: maxFile + 1 }, 0)).reason).toContain("10 MiB");
  expect((await download(api, file, 5)).reason).toContain("limit");
});

it("enforces the actual streamed size and redacts credentials in text", async () => {
  const api = new Slack("bot", "app", new AbortController().signal);
  vi.spyOn(api, "download").mockResolvedValue(new Response(new Uint8Array(maxFile + 1)));
  expect((await download(api, file, 0)).reason).toContain("10 MiB");
  const content = await extracted(new TextEncoder().encode("Hello password=example123"), "text/plain");
  expect(content).toEqual({ text: "Hello [redacted]", filtered: true });
});

it("delivers file-only text and images as untrusted content, and removes metadata when unlinked", async () => {
  const f = fixture();
  vi.spyOn(f.api, "download").mockImplementation(async (url) => new Response(url.endsWith("image.png") ? "png-data" : "A password=example123"));
  f.store.ingest(f.link, { ...message(""), files: [raw(), raw({ id: "FTWO", name: "image.png", mimetype: "image/png", url_private_download: "https://files.slack.com/image.png" })] }, identity);
  const row = f.store.one<Row>("SELECT * FROM inbox")!;
  expect(row.text).toContain("report.txt");
  await f.drain(); await f.dispatch();
  const result = await f.tool(row.id);
  expect(result).toHaveProperty("content");
  const serialized = JSON.stringify(result);
  expect(serialized).toContain("[redacted]");
  expect(serialized).not.toContain("example123");
  expect(serialized).toContain('"type":"image"');
  f.store.bind(identity.team, f.link.channel, null);
  expect(f.store.row(row.id)).toBeUndefined();
});

it("does not deliver a file when the channel is unlinked while downloading", async () => {
  const f = fixture();
  vi.spyOn(f.api, "download").mockImplementation(async () => {
    f.store.bind(identity.team, f.link.channel, null);
    return new Response("private");
  });
  f.store.ingest(f.link, { ...message(""), files: [raw()] }, identity);
  const row = f.store.one<Row>("SELECT * FROM inbox")!;
  await f.drain(); await f.dispatch();
  expect(await f.tool(row.id)).toBe("Question closed.");
});

function pdf(text: string) {
  const stream = `BT /F1 12 Tf 72 700 Td (${text}) Tj ET`;
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`];
  let body = "%PDF-1.4\n", offsets = [0];
  for (const [i, object] of objects.entries()) { offsets.push(body.length); body += `${i + 1} 0 obj\n${object}\nendobj\n`; }
  const xref = body.length;
  body += `xref\n0 ${offsets.length}\n0000000000 65535 f \n` + offsets.slice(1).map(n => `${String(n).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(body);
}

it("extracts PDF text and redacts credentials", async () => {
  const result = await extracted(pdf("password=example123"), "application/pdf");
  expect(result).toEqual({ text: "[redacted]", filtered: true });
});

it("reconciles an ambiguous upload retry without creating duplicate attachments", async () => {
  const f = fixture();
  const names: string[] = [], bodies: string[] = [];
  vi.spyOn(f.api, "download").mockImplementation(async () => new Response("password=example123"));
  vi.spyOn(f.board, "attachments").mockImplementation(async () => names.map(fileName => ({ fileName })));
  vi.spyOn(f.board, "upload").mockImplementation(async (_id, name, _mime, bytes) => {
    names.push(name); bodies.push(new TextDecoder().decode(bytes));
    throw new Error("ambiguous response");
  });
  f.store.ingest(f.link, { ...message("Make a task"), files: [raw()] }, identity);
  await f.selectTask();
  await f.drain();
  expect(names).toHaveLength(1);
  expect(bodies).toEqual(["[redacted]"]);
  await f.drain();
  expect(names).toHaveLength(1);
  expect(f.store.card(f.link.id, "11.000001")).toBeDefined();
});

it("attaches an unchanged readable PDF and replaces a filtered PDF with redacted text", async () => {
  for (const [content, expectedMime, expected] of [["ordinary text", "application/pdf", "%PDF"], ["token=example123", "text/plain", "[redacted]"]] as const) {
    const f = fixture();
    const data = pdf(content), uploads: { mime: string; text: string; name: string }[] = [];
    vi.spyOn(f.api, "download").mockImplementation(async () => new Response(data));
    vi.spyOn(f.board, "attachments").mockResolvedValue([]);
    vi.spyOn(f.board, "upload").mockImplementation(async (_id, name, mime, bytes) => {
      uploads.push({ mime, text: new TextDecoder().decode(bytes), name });
      return undefined;
    });
    f.store.ingest(f.link, { ...message("Make a task"), files: [raw({ mimetype: "application/pdf", name: "report.pdf" })] }, identity);
    await f.selectTask(); await f.drain();
    expect(uploads).toHaveLength(1);
    expect(uploads[0].mime).toBe(expectedMime);
    expect(uploads[0].text).toContain(expected);
    if (expectedMime === "text/plain") expect(uploads[0].name).toContain("redacted.txt");
  }
});

it("retains file metadata in recovery and refreshes it for a delayed alert", async () => {
  const { recover } = await import("./slack");
  const f = fixture();
  f.call.mockResolvedValueOnce({ messages: [{ ...message(""), files: [raw()] }] });
  await recover(f.api, f.store, f.link, identity, 12);
  expect(f.store.one<Row>("SELECT * FROM inbox")?.text).toBe("report.txt");
  f.store.bind(identity.team, f.link.channel, f.link.project, 10, { purpose: "alerts", delay: 5 });
  const alert = { type: "message", ts: "11.000002", bot_id: "BOTHER", files: [raw({ name: "old.txt" })] };
  f.store.ingest(f.link, alert, identity);
  f.call.mockResolvedValueOnce({ messages: [{ ...alert, files: [raw({ name: "updated.txt" })] }] });
  const row = f.store.one<Row>("SELECT * FROM inbox WHERE alert=1")!;
  await f.intake.handle(f.store.current(f.link.id)!, row);
  expect(JSON.parse(f.store.row(row.id)!.files)[0].name).toBe("updated.txt");
});

it("records granted bot scopes without disabling text API calls", async () => {
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { headers: { "x-oauth-scopes": "chat:write,users:read" } }));
  vi.stubGlobal("fetch", fetcher);
  const api = new Slack("bot", "app", new AbortController().signal);
  await expect(api.call("users.info", { user: "UONE" })).resolves.toEqual({ ok: true });
  expect(api.scopes?.has("files:read")).toBe(false);
});

it("limits extracted text per file and fetch and names excess files", async () => {
  const f = fixture();
  vi.spyOn(f.api, "download").mockImplementation(async () => new Response("x".repeat(9000)));
  const items = Array.from({ length: 6 }, (_, index) => raw({ id: `F${index}`, name: `note${index}.txt` }));
  f.store.ingest(f.link, { ...message(""), files: items }, identity);
  const row = f.store.one<Row>("SELECT * FROM inbox")!;
  await f.drain(); await f.dispatch();
  const result = JSON.parse(String(await f.tool(row.id))).untrustedMessages[0].files;
  expect(result.map((entry: { text?: string }) => entry.text?.length ?? 0)).toEqual([8000, 8000, 8000, 8000, 0, 0]);
  expect(result[5].reason).toContain("limit");
});

it("does not attach a file if its channel is unlinked during the task download", async () => {
  const f = fixture();
  const uploaded = vi.spyOn(f.board, "upload");
  vi.spyOn(f.board, "attachments").mockResolvedValue([]);
  let downloads = 0;
  vi.spyOn(f.api, "download").mockImplementation(async () => {
    if (++downloads === 2) f.store.bind(identity.team, f.link.channel, null);
    return new Response("content");
  });
  f.store.ingest(f.link, { ...message("Make a task"), files: [raw()] }, identity);
  await f.selectTask(); await f.drain();
  expect(uploaded).not.toHaveBeenCalled();
  expect(f.store.current(f.link.id)).toBeUndefined();
});

it("returns file metadata and a reason when the file is unavailable", async () => {
  const f = fixture();
  vi.spyOn(f.api, "download").mockImplementation(async () => new Response(null, { status: 404 }));
  f.store.ingest(f.link, { ...message(""), files: [raw()] }, identity);
  const row = f.store.one<Row>("SELECT * FROM inbox")!;
  await f.drain(); await f.dispatch();
  const result = JSON.parse(String(await f.tool(row.id))).untrustedMessages[0].files[0];
  expect(result).toMatchObject({ name: "report.txt", type: "text/plain", size: 12, reason: expect.stringContaining("404") });
});

it("creates the task and reports the file when Slack returns a redirect", async () => {
  const f = fixture();
  const fetcher = vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://files-origin.slack.com/denied" } }));
  vi.stubGlobal("fetch", fetcher);
  vi.spyOn(f.board, "attachments").mockResolvedValue([]);
  const upload = vi.spyOn(f.board, "upload");
  f.store.ingest(f.link, { ...message("Make a task"), files: [raw()] }, identity);
  await f.selectTask();
  await f.drain();
  expect(f.store.card(f.link.id, "11.000001")).toBeDefined();
  expect(upload).not.toHaveBeenCalled();
  expect(fetcher).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ redirect: "manual" }));
  expect(f.call.mock.calls.some(([, args]) => String(args?.text).includes("report.txt: нет права files:read или нет доступа к файлу"))).toBe(true);
});

it("filters credentials from UTF-16 and Windows-1251 text, and does not attach undecodable text", async () => {
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("password=example123", "utf16le")]);
  const cp1251 = Buffer.concat([Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x20]), Buffer.from("password=example123")]);
  for (const data of [utf16, cp1251]) {
    const result = await extracted(data, "text/plain");
    expect(result?.filtered).toBe(true);
    expect(result?.text).toContain("[redacted]");
    expect(result?.text).not.toContain("example123");
    const example = fixture();
    const bodies: string[] = [];
    vi.spyOn(example.api, "download").mockImplementation(async () => new Response(data));
    vi.spyOn(example.board, "attachments").mockResolvedValue([]);
    vi.spyOn(example.board, "upload").mockImplementation(async (_id, name, mime, bytes) => {
      expect(name).toContain("redacted.txt");
      expect(mime).toBe("text/plain");
      bodies.push(new TextDecoder().decode(bytes));
      return undefined;
    });
    example.store.ingest(example.link, { ...message("Make a task"), files: [raw()] }, identity);
    await example.selectTask(); await example.drain();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("[redacted]");
    expect(bodies[0]).not.toContain("example123");
  }
  const f = fixture();
  vi.spyOn(f.api, "download").mockImplementation(async () => new Response(new Uint8Array([0x70, 0, 0x77, 0])));
  vi.spyOn(f.board, "attachments").mockResolvedValue([]);
  const upload = vi.spyOn(f.board, "upload");
  f.store.ingest(f.link, { ...message("Make a task"), files: [raw()] }, identity);
  await f.selectTask(); await f.drain();
  expect(upload).not.toHaveBeenCalled();
  expect(f.store.card(f.link.id, "11.000001")).toBeDefined();
  expect(f.call.mock.calls.some(([, args]) => String(args?.text).includes("не получается безопасно прочитать текст"))).toBe(true);
});

it("keeps downloaded file bytes in memory without writing copies to disk", async () => {
  const fs = (await import("node:fs")).default;
  const fsp = (await import("node:fs/promises")).default;
  const write = vi.spyOn(fs, "writeFile");
  const writeSync = vi.spyOn(fs, "writeFileSync");
  const writeStream = vi.spyOn(fs, "createWriteStream");
  const writePromise = vi.spyOn(fsp, "writeFile");
  try {
    const f = fixture();
    vi.spyOn(f.api, "download").mockImplementation(async () => new Response(pdf("ordinary text")));
    vi.spyOn(f.board, "attachments").mockResolvedValue([]);
    vi.spyOn(f.board, "upload").mockResolvedValue(undefined);
    f.store.ingest(f.link, { ...message("Make a task"), files: [raw({ mimetype: "application/pdf", name: "report.pdf" })] }, identity);
    await f.selectTask(); await f.drain();
    expect(f.store.card(f.link.id, "11.000001")).toBeDefined();
    expect(write).not.toHaveBeenCalled();
    expect(writeSync).not.toHaveBeenCalled();
    expect(writeStream).not.toHaveBeenCalled();
    expect(writePromise).not.toHaveBeenCalled();
  } finally { write.mockRestore(); writeSync.mockRestore(); writeStream.mockRestore(); writePromise.mockRestore(); }
});

it("reads YAML and scripts served as application/*, not binary content", async () => {
  const bytes = (text: string) => new TextEncoder().encode(text);
  expect(await extracted(bytes("key: value"), "application/x-yaml")).toEqual({ text: "key: value", filtered: false });
  expect(await extracted(bytes("#!/bin/sh\npassword=example123"), "application/x-sh")).toMatchObject({ filtered: true });
  expect(await extracted(new Uint8Array([0x50, 0x4b, 3, 4, 0]), "application/zip")).toBeNull();
  expect(await extracted(new Uint8Array([0x1f, 0x8b, 0xff]), "application/gzip")).toBeNull();
});
