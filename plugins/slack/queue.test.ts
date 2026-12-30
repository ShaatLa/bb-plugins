import { expect, it, vi } from "vitest";
import { fixture, identity, message } from "./fixture";
import { statusEmojis } from "./intake";
import { SlackError } from "./slack";
import { queuePlaces } from "./board";

async function created() {
  const f = fixture();
  vi.spyOn(f.api, "download").mockResolvedValue(new Response(null, { status: 404 }));
  vi.spyOn(f.board, "attachments").mockResolvedValue([]);
  f.store.ingest(f.link, { ...message("Make a task"), files: [
    { id: "FONE", name: "report.txt", mimetype: "text/plain", size: 12, url_private_download: "https://files.slack.com/report.txt" },
  ] }, identity);
  await f.selectTask();
  f.call.mockClear();
  f.call.mockImplementation(async (method) => method === "chat.getPermalink" ? { permalink: "https://example.com" }
    : method === "conversations.info" ? { channel: { name: "requests", is_private: false } }
    : method === "chat.postMessage" ? { ok: true, ts: "12.000001" } : { ok: true });
  await f.drain();
  const postedText = String(f.call.mock.calls.find(([m]) => m === "chat.postMessage")?.[1]?.text);
  f.call.mockClear();
  return { ...f, postedText };
}

it("updates the original message with the board position, preserves file errors, and clears it on exit", async () => {
  const f = await created();
  const emoji = f.postedText.split(" ").at(-1)!;
  expect(statusEmojis.waiting).toContain(emoji);
  expect(f.postedText).toBe(`Задача EXA-1 создана. Она ждёт разбора. Не удалось приложить: report.txt: не удалось скачать файл (404) ${emoji}`);
  const queue = vi.spyOn(f.board, "queue").mockResolvedValue([...Array.from({ length: 8 }, (_, i) => ({ taskId: `other${i}`, position: i + 1, threadId: null })), { taskId: f.task.id, position: 9, threadId: null }]);
  await f.intake.syncQueue();
  expect(f.call).toHaveBeenCalledWith("chat.update", expect.objectContaining({ channel: "CONE", ts: "12.000001", text: `Задача EXA-1 создана. В очереди 9-я. Не удалось приложить: report.txt: не удалось скачать файл (404) ${emoji}` }));
  f.call.mockClear();
  await f.intake.syncQueue();
  expect(f.call).not.toHaveBeenCalled();
  queue.mockResolvedValue([{ taskId: "other1", position: 1, threadId: null }, { taskId: "other2", position: 2, threadId: null }, { taskId: f.task.id, position: 3, threadId: null }]);
  await f.intake.syncQueue();
  expect(f.call).toHaveBeenCalledWith("chat.update", expect.objectContaining({ text: `Задача EXA-1 создана. В очереди 3-я. Не удалось приложить: report.txt: не удалось скачать файл (404) ${emoji}` }));
  queue.mockResolvedValue([]);
  await f.intake.syncQueue();
  expect(f.call).toHaveBeenLastCalledWith("chat.update", expect.objectContaining({ text: f.postedText }));
  expect(f.call.mock.calls.every(([method]) => method === "chat.update")).toBe(true);
});

it("logs queue and Slack failures, retries, and leaves other delivery and reactions working", async () => {
  const f = await created();
  const queue = vi.spyOn(f.board, "queue").mockRejectedValueOnce(new Error("board unavailable"))
    .mockResolvedValue([{ taskId: f.task.id, position: 2, threadId: null }]);
  await f.intake.syncQueue();
  expect(f.harness.logEntries.some((e) => e.message.includes("board unavailable"))).toBe(true);
  f.call.mockRejectedValueOnce(new SlackError("ratelimited"));
  await f.intake.syncQueue();
  expect(f.harness.logEntries.some((e) => e.message.includes("ratelimited"))).toBe(true);
  f.task.status = "delivered";
  await f.intake.react(await f.intake.complete());
  await f.drain();
  expect(f.call.mock.calls.some(([m, args]) => m === "chat.postMessage" && String(args?.text).includes("выполнена"))).toBe(true);
  expect(f.call.mock.calls.some(([m]) => m === "reactions.add")).toBe(true);
  await f.intake.syncQueue();
  expect(queue).toHaveBeenCalledTimes(3);
  expect(f.call.mock.calls.filter(([m]) => m === "chat.update")).toHaveLength(2);
});


it("reads the project-wide ranks through the Work Board RPC", async () => {
  const f = fixture();
  f.harness.sdk.stub("plugins.callRpc", async ({ method, input }: { method: string; input: unknown }) => {
    expect(method).toBe("projectQueueList");
    expect(input).toEqual({ projectId: "tracker" });
    return { entries: [{ taskId: "card", position: 9, threadId: null }], returning: [] };
  });
  expect(await f.board.queue("tracker")).toEqual([{ taskId: "card", position: 9, threadId: null }]);
});


it("uses dense board places, excludes waiting entries and hides a lead's current card", () => {
  const entries = [
    { taskId: "blocked", position: 1, threadId: null, waiting: { reason: "blocked" } },
    { taskId: "current", position: 2, threadId: "lead" },
    { taskId: "behind", position: 3, threadId: "lead", waiting: { reason: "behind_head" } },
    { taskId: "cap", position: 4, threadId: null, waiting: { reason: "project_limit", cap: true } },
    { taskId: "ready", position: 5, threadId: null, waiting: { reason: "behind_head" } },
    { taskId: "skipped", position: 6, threadId: null, waiting: { reason: "auto_skipped" } },
  ];
  expect([...queuePlaces(entries)]).toEqual([["ready", 2]]);
});

it("clears the number when a queued card starts or begins waiting", async () => {
  const f = await created();
  const queue = vi.spyOn(f.board, "queue").mockResolvedValue([{ taskId: f.task.id, position: 1, threadId: null }]);
  await f.intake.syncQueue();
  queue.mockResolvedValue([{ taskId: f.task.id, position: 1, threadId: "lead" }]);
  await f.intake.syncQueue();
  expect(f.call).toHaveBeenLastCalledWith("chat.update", expect.objectContaining({ text: expect.stringContaining("Она ждёт разбора.") }));
  queue.mockResolvedValue([{ taskId: f.task.id, position: 1, threadId: null }]);
  await f.intake.syncQueue();
  queue.mockResolvedValue([{ taskId: f.task.id, position: 1, threadId: null, waiting: { reason: "blocked" } }]);
  await f.intake.syncQueue();
  expect(f.call).toHaveBeenLastCalledWith("chat.update", expect.objectContaining({ text: expect.stringContaining("Она ждёт разбора.") }));
});

it("stops retrying a deleted creation message after logging the error", async () => {
  const f = await created();
  vi.spyOn(f.board, "queue").mockResolvedValue([{ taskId: f.task.id, position: 1, threadId: null }]);
  f.call.mockRejectedValueOnce(new SlackError("message_not_found"));
  await f.intake.syncQueue();
  await f.intake.syncQueue();
  expect(f.call.mock.calls.filter(([method]) => method === "chat.update")).toHaveLength(1);
  expect(f.harness.logEntries.some((e) => e.message.includes("message_not_found"))).toBe(true);
});

it("shows the dense board number after a blocked entry and removes it when the task waits", async () => {
  const f = await created();
  const queue = vi.spyOn(f.board, "queue").mockResolvedValue([
    { taskId: "other", position: 1, threadId: null, waiting: { reason: "blocked" } },
    { taskId: f.task.id, position: 2, threadId: null },
  ]);
  await f.intake.syncQueue();
  expect(f.call).toHaveBeenLastCalledWith("chat.update", expect.objectContaining({ text: expect.stringContaining("В очереди 1-я.") }));
  queue.mockResolvedValue([{ taskId: f.task.id, position: 1, threadId: null, waiting: { reason: "auto_skipped" } }]);
  await f.intake.syncQueue();
  expect(f.call).toHaveBeenLastCalledWith("chat.update", expect.objectContaining({ text: expect.stringContaining("Она ждёт разбора.") }));
});

it("stops updating the rest of a channel when the link is removed mid-pass", async () => {
  const f = await created();
  f.store.run("INSERT INTO cards(id,key,link,root,state,created_ts,created_body) SELECT 'second','EXA-2',link,'other',state,'13.1',created_body FROM cards WHERE id=?", f.task.id);
  vi.spyOn(f.board, "queue").mockResolvedValue([
    { taskId: f.task.id, position: 1, threadId: null },
    { taskId: "second", position: 2, threadId: null },
  ]);
  f.call.mockImplementation(async () => { f.store.bind(identity.team, "CONE", null); return { ok: true }; });
  await f.intake.syncQueue();
  expect(f.call.mock.calls.filter(([method]) => method === "chat.update")).toHaveLength(1);
});

it.each(["Она ждёт разбора", "Она ждёт разбора."])("updates a stored creation message with %s", async (waiting) => {
  const f = await created();
  const text = `Задача EXA-1 создана. ${waiting} :hourglass:`;
  f.store.run("UPDATE cards SET created_body=? WHERE id=?", JSON.stringify({ text }), f.task.id);
  const queue = vi.spyOn(f.board, "queue").mockResolvedValue([{ taskId: f.task.id, position: 2, threadId: null }]);
  await f.intake.syncQueue();
  expect(f.call).toHaveBeenLastCalledWith("chat.update", expect.objectContaining({ text: "Задача EXA-1 создана. В очереди 1-я :hourglass:" }));
  queue.mockResolvedValue([]);
  await f.intake.syncQueue();
  expect(f.call).toHaveBeenLastCalledWith("chat.update", expect.objectContaining({ text: "Задача EXA-1 создана. Она ждёт разбора :hourglass:" }));
});
