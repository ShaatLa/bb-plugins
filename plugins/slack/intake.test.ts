import { expect, it, vi } from "vitest";
import { experimental_PluginRpcCallError } from "@get-bb/plugin-sdk";
import { fixture, identity, message, project } from "./fixture";
import { receive } from "./socket";
import { interact } from "./actions";
import { recover, SlackError } from "./slack";
import { title } from "./messages";
import { statusEmojis } from "./intake";
import type { Card, Row } from "./store";

it("sends all human text to the manager without assigning meaning in the plugin", async () => {
  const f = fixture();
  const texts = ["Спасибо!", "Где отчёт?", "Проверь выгрузку", "Sam, please review this", "👍", "Can you help"];
  texts.forEach((text, i) => f.store.ingest(f.link, message(text, "11.00" + i), identity));
  for (const text of ["token=example", "password: secret", "xapp-123456789012345"])
    f.store.ingest(f.link, message(text, "12.0001"), identity);
  await f.drain();
  await f.dispatch();
  expect(f.send).toHaveBeenCalledOnce();
  const first = f.store.one<Row>("SELECT * FROM inbox ORDER BY ts")!;
  const payload = JSON.parse(String(await f.tool(first.id)));
  expect(payload.untrustedMessages.map((i: Row) => i.text)).toEqual(texts);
  expect(f.call.mock.calls.filter(([method]) => method === "chat.postMessage")).toHaveLength(0);
  expect(f.store.all("SELECT * FROM cards")).toHaveLength(0);
});

it("acks duplicates, ignores unrelated sources, preserves a stable create key and retries delivery independently", async () => {
  const f = fixture(),
    session = { api: f.api, identity };
  const post = (overrides: object = {}) =>
    receive(
      session,
      f.store,
      {
        envelope_id: "env",
        type: "events_api",
        payload: { team_id: identity.team, event: { ...message("Fix the export"), ...overrides } },
      },
      f.error,
    );
  post({ channel: "COTHER" });
  post({ bot_id: "BOTHER" });
  post({ subtype: "message_changed" });
  post({ user: "UBOT" });
  expect(f.store.all("SELECT * FROM inbox")).toHaveLength(0);
  expect(JSON.parse(post()!).envelope_id).toBe("env");
  post();
  await f.selectTask();
  f.call.mockClear();
  f.state.failCreate = true;
  await f.drain();
  f.state.failCreate = false;
  f.call.mockResolvedValueOnce({ permalink: "https://example.com/p1" }).mockRejectedValueOnce(new Error());
  await f.drain();
  await f.drain();
  post();
  await f.drain();
  const calls = f.rpc.mock.calls.map((x) => x[0]).filter((c) => c.method === "createTask");
  expect(calls).toHaveLength(2);
  expect(calls[0].input).toEqual(calls[1].input);
  expect(calls[0].input.description).toContain("UONE");
  expect(calls[0].input.description).toContain("https://example.com");
  expect(calls[0].input.queue).toBeUndefined();
  expect(f.call.mock.calls.filter(([m]) => m === "chat.postMessage").map(([, d]) => d?.client_msg_id)).toEqual([
    expect.any(String),
    expect.any(String),
  ]);
  f.task.status = "delivered";
  await f.intake.complete();
  await f.intake.complete();
  await f.drain();
  expect(f.call.mock.calls.filter(([, a]) => String(a?.text).includes("выполнена"))).toHaveLength(1);
});

it("discovers an old thread on a later page, retries an interrupted gap, and deduplicates replay vs live", async () => {
  const f = fixture();
  const old = message("Fix the OLD bug", "2.000000");
  const reply = { ...message("Please fix this"), thread_ts: old.ts };
  const responses = [
    { messages: [], response_metadata: { next_cursor: "next" } },
    { messages: [{ ...old, reply_count: 1 }] },
    { messages: [old, reply] },
  ];
  f.call.mockResolvedValueOnce(responses[0]).mockRejectedValueOnce(new Error());
  await expect(recover(f.api, f.store, f.link, identity, 12)).rejects.toThrow();
  expect(f.store.current(f.link.id)?.covered).toBe(10);
  for (const body of responses) f.call.mockResolvedValueOnce(body);
  await recover(f.api, f.store, f.link, identity, 12);
  expect(f.call.mock.calls[2][1]).not.toHaveProperty("oldest");
  expect(f.store.all("SELECT * FROM inbox")).toHaveLength(1);
  f.store.ingest(f.link, reply, identity);
  await f.selectTask();
  await f.drain();
  expect(f.store.card(f.link.id, old.ts)).toBeDefined();
  expect(f.store.current(f.link.id)?.covered).toBe(12);
});

it("requires the author, channel, thread and pending result before creating once", async () => {
  const f = fixture();
  f.state.dod = "on";
  const m = message("Было бы хорошо добавить PDF");
  f.store.ingest(f.link, m, identity);
  await f.drain();
  await f.dispatch();
  const row = f.store.all<Row>("SELECT * FROM inbox")[0];
  await f.tool(row.id);
  await f.decide(row.id, "offer");
  await f.drain();
  expect(f.store.card(f.link.id, m.ts)).toBeUndefined();
  const base = { team: { id: identity.team }, user: { id: "UONE" } };
  const act = (body: object) => interact(f.api, f.store, identity, body, f.error);
  const button = {
    ...base,
    type: "block_actions",
    channel: { id: "CONE" },
    message: { thread_ts: m.ts },
    trigger_id: "example",
    actions: [{ action_id: "task", value: row.id }],
  };
  act({ ...button, user: { id: "UOTHER" } });
  act({ ...button, channel: { id: "COTHER" } });
  act({ ...button, message: { thread_ts: "0.000001" } });
  act({ ...button, actions: [{ action_id: "question", value: row.id }] });
  expect(f.store.row(row.id)?.state).toBe("offer");
  act(button);
  await f.drain();
  expect(f.store.row(row.id)?.state).toBe("result");
  act({ ...button, actions: [{ action_id: "result", value: row.id }] });
  expect(f.call).toHaveBeenCalledWith("views.open", expect.anything());
  const modal = (value: string) => ({
    ...base,
    type: "view_submission",
    view: { callback_id: "slack_result", private_metadata: row.id, state: { values: { result: { text: { value } } } } },
  });
  expect(act(modal(""))?.response_action).toBe("errors");
  act(modal("PDF opens"));
  act(modal("stale"));
  await f.drain();
  expect(f.rpc).toHaveBeenCalledWith(
    expect.objectContaining({ method: "createTask", input: expect.objectContaining({ dodItems: ["PDF opens"] }) }),
  );
  expect(f.store.card(f.link.id, m.ts)).toBeDefined();
});
it("never delivers a job after changing its target", async () => {
  const f = fixture();
  f.store.ingest(f.link, message("Fix this"), identity);
  await f.selectTask();
  f.call.mockImplementationOnce(async () => {
    f.store.bind(identity.team, "CONE", "other");
    return { permalink: "https://example.com" };
  });
  await f.drain();
  expect(f.rpc.mock.calls.some(([x]) => x.method === "createTask")).toBe(false);
});

it("resolves the default completion role and respects disabled and missing roles", async () => {
  const f = fixture();
  f.store.ingest(f.link, message("Fix the export"), identity);
  await f.selectTask();
  await f.drain();
  f.task.status = "done";
  const base = { id: f.task.projectId, prefix: "EXA", name: "Example", linkedBbProjectId: null };
  f.intake.board.projects = async () => [{ ...base, workflowPolicy: { doneStatus: null } }];
  await f.intake.complete();
  f.intake.board.projects = async () => [{ ...base, statuses: [{ id: "delivered" }] }];
  await f.intake.complete();
  expect(f.store.all("SELECT * FROM outbox")).toHaveLength(0);
  f.intake.board.projects = async () => [base];
  await f.intake.complete();
  expect(f.store.all("SELECT * FROM outbox")).toHaveLength(1);
});

it("creates at most one task when authors accept two offers in the same discussion", async () => {
  const f = fixture();
  const first = await f.question("Improve the report");
  const second = { ...message("Include totals", "12.001"), user: "UTWO", thread_ts: first.root };
  f.store.ingest(f.link, second, identity);
  await f.drain();
  const { untrustedMessages: items } = JSON.parse(String(await f.tool(first.id)));
  for (const { id } of items) await f.decide(id, "offer");
  await f.drain();
  expect(f.store.all("SELECT * FROM cards")).toHaveLength(0);
  expect(f.call.mock.calls.filter(([method]) => method === "chat.postMessage")).toHaveLength(2);
  for (const { id, author } of items) {
    const click = {
      type: "block_actions",
      team: { id: identity.team },
      channel: { id: f.link.channel },
      message: { thread_ts: first.root },
      trigger_id: "example",
      actions: [{ action_id: "task", value: id }],
    };
    interact(f.api, f.store, identity, { ...click, user: { id: "UOTHER" } }, f.error);
    expect(f.store.row(id)?.state).toBe("offer");
    interact(f.api, f.store, identity, { ...click, user: { id: author } }, f.error);
    interact(f.api, f.store, identity, { ...click, user: { id: author } }, f.error);
  }
  await f.drain();
  expect(f.rpc.mock.calls.filter(([r]) => r.method === "createTask")).toHaveLength(1);
  expect(f.store.all("SELECT * FROM cards")).toHaveLength(1);
});

it("names in Russian why a file was not attached to the task", async () => {
  const f = fixture();
  vi.spyOn(f.api, "download").mockImplementation(async () => new Response(null, { status: 404 }));
  vi.spyOn(f.board, "attachments").mockResolvedValue([]);
  const files = [
    { id: "FONE", name: "report.txt", mimetype: "text/plain", size: 12, url_private_download: "https://files.slack.com/report.txt" },
    { id: "FTWO", name: "huge.png", mimetype: "image/png", size: 11 * 1024 * 1024, url_private_download: "https://files.slack.com/huge.png" },
  ];
  f.store.ingest(f.link, { ...message("Make a task"), files }, identity);
  await f.selectTask();
  await f.drain();
  expect(f.call).toHaveBeenCalledWith(
    "chat.postMessage",
    expect.objectContaining({
      text: expect.stringContaining("Не удалось приложить: report.txt: не удалось скачать файл (404); huge.png: файл больше 10 МиБ"),
    }),
  );
});

it.each([
  ["<@UBOT>, fix the export", "fix the export"],
  ["<@UBOT|assistant>: fix <https://example.com/a?b=1&amp;c=2|the export>", "fix the export"],
  ["See <https://example.com/a?b=1&amp;c=2> now", "See https://example.com/a?b=1&c=2 now"],
  ["Ask <@UKNOWN> and <@UGONE> in <#CKNOWN|> not <#CGONE>", "Ask @Sam and in #requests not"],
  ["<!here> <!subteam^SONE|@support> <!subteam^STWO> due <!date^1700000000^{date}|today> &lt;b&gt;", "@here @support due today <b>"],
  ["<@UBOT> <@UGONE>", "Сообщение из Slack"],
  ["*<@UBOT>*", "Сообщение из Slack"],
  ["*_<@UBOT>_* ~<@UGONE>, <@UBOT>~", "Сообщение из Slack"],
  ["*<@UBOT>* fix the *export*", "fix the *export*"],
  ["*Incident* <@UBOT> *P1*", "*Incident* *P1*"],
  ["(<@UGONE>) [*<@UBOT>*]", "Сообщение из Slack"],
])("titles a task without Slack codes: %s", async (text, expected) => {
  const f = fixture();
  f.call.mockImplementation(async (method, args) => {
    if (args?.user === "UKNOWN") return { user: { name: "sam", profile: { display_name: "Sam" } } };
    if (args?.channel === "CKNOWN") return { channel: { name: "requests", is_private: false } };
    throw new Error("not_found");
  });
  f.store.ingest(f.link, message(text), identity);
  expect(await title(f.api, identity.bot, f.store.one<Row>("SELECT * FROM inbox")!)).toBe(expected);
});

it("titles an alert without the bare ids of its rich text", async () => {
  const f = fixture();
  const row = {
    text: "#1234 down (@U012ABCDEF) [#C012ABCDEF] owner:@U012ABCDEF @U000000BOT <https://example.com/#C012ABCDEF>",
    alert: 1,
    files: "[]",
  } as Row;
  f.call.mockRejectedValue(new Error("not_found"));
  expect(await title(f.api, "U000000BOT", row)).toBe("#1234 down owner: https://example.com/#C012ABCDEF");
});

it("creates the task with the file name when only the mention is left, and keeps the message in the description", async () => {
  const f = fixture();
  vi.spyOn(f.api, "download").mockImplementation(async () => new Response(null, { status: 404 }));
  vi.spyOn(f.board, "attachments").mockResolvedValue([]);
  const files = [{ id: "FONE", name: "report.txt", mimetype: "text/plain", size: 12, url_private_download: "https://files.slack.com/report.txt" }];
  f.store.ingest(f.link, { ...message("*<@UBOT>*"), files }, identity);
  await f.selectTask();
  await f.drain();
  const { input } = f.rpc.mock.calls.map(([c]) => c).find((c) => c.method === "createTask")!;
  expect(input.title).toBe("report.txt");
  expect(input.description).toContain("> UONE: *<@UBOT>*");
});

it("sets the card source to the channel and discussion root permalink without message text or people", async () => {
  const f = fixture();
  const root = "10.000001";
  f.call.mockImplementation(async (method, args) => {
    if (method === "conversations.info") return { channel: { name: "support-requests", is_private: false } };
    if (method === "chat.getPermalink") {
      expect(args).toEqual({ channel: f.link.channel, message_ts: root });
      return { permalink: "https://example.slack.com/archives/CONE/p10000001" };
    }
    return { ok: true };
  });
  f.store.ingest(f.link, { ...message("Reply asking for work", "12.000001"), user: "UONE", thread_ts: root }, identity);
  await f.selectTask();
  await f.drain();
  const { input } = f.rpc.mock.calls.map(([c]) => c).find((c) => c.method === "createTask")!;
  expect(input.source).toEqual({
    label: "Slack · #support-requests",
    url: "https://example.slack.com/archives/CONE/p10000001",
  });
  expect(JSON.stringify(input.source)).not.toContain("UONE");
  expect(JSON.stringify(input.source)).not.toContain("Reply asking for work");
  expect(f.store.card(f.link.id, root)?.sourced).toBe(1);
});

it("still creates the card and logs the reason when Slack gives no usable permalink", async () => {
  const f = fixture();
  f.store.ingest(f.link, message("Create card without link"), identity);
  await f.selectTask();
  f.call.mockImplementation(async (method) => {
    if (method === "chat.getPermalink") throw new SlackError("message_not_found");
    return { ok: true };
  });
  await f.drain();
  const { input } = f.rpc.mock.calls.map(([c]) => c).find((c) => c.method === "createTask")!;
  expect(input).not.toHaveProperty("source");
  expect(f.store.card(f.link.id, "11.000001")?.sourced).toBe(1);
  expect(f.harness.logEntries.some((entry) => entry.level === "warn" && entry.message.includes("message_not_found"))).toBe(true);
});

it("still creates the card when Work Board does not accept source yet, logs why, and backfills later", async () => {
  const f = fixture();
  let supportsSource = false;
  const updates: unknown[] = [];
  f.harness.sdk.stub("plugins.callRpc", async ({ method, input }: { method: string; input: any }) => {
    if (method === "listProjects") return { projects: [project] };
    if (method === "config.get") return { projectId: project.id, values: { manager: f.state.manager, dodEnabled: "off" } };
    if (method === "listTaskRows") return { tasks: input.taskIds.includes(f.task.id) ? [f.task] : [] };
    if (method === "createTask") {
      if (input.source !== undefined && !supportsSource) {
        throw new experimental_PluginRpcCallError({ code: "invalid_input", message: "rpc input validation failed" });
      }
      return { ok: true, task: f.task };
    }
    if (method === "updateTask") {
      if (!supportsSource) {
        throw new experimental_PluginRpcCallError({ code: "invalid_input", message: "rpc input validation failed" });
      }
      updates.push(input);
      return { ok: true, task: { ...f.task, source: input.source } };
    }
    throw new Error(method);
  });
  f.store.ingest(f.link, message("Create before Work Board supports source"), identity);
  await f.selectTask();
  await f.drain();
  expect(f.store.card(f.link.id, "11.000001")).toMatchObject({ id: f.task.id, sourced: 0 });
  expect(f.harness.logEntries.some((entry) => entry.level === "warn" && entry.message.includes("rpc input validation failed"))).toBe(true);

  await f.intake.syncSources(f.error);
  expect(updates).toHaveLength(0);
  expect(f.store.card(f.link.id, "11.000001")?.sourced).toBe(0);

  supportsSource = true;
  await f.intake.syncSources(f.error);
  expect(updates).toEqual([{ taskId: f.task.id, source: { label: "Slack · #requests", url: "https://example.com/p1" } }]);
  expect(updates[0]).not.toHaveProperty("description");
  expect(f.store.card(f.link.id, "11.000001")?.sourced).toBe(1);

  await f.intake.syncSources(f.error);
  expect(updates).toHaveLength(1);
});

it("backfills earlier cards once without changing description and handles refused or missing cards", async () => {
  const f = fixture();
  f.store.run(
    "INSERT INTO cards(id,key,link,root,state,sourced) VALUES('c1','EXA-1',?,'10.1','',0),('c2','EXA-2',?,'10.2','',0),('c3','EXA-3',?,'10.3','',0),('c4','EXA-4',?,'10.4','',0)",
    f.link.id,
    f.link.id,
    f.link.id,
    f.link.id,
  );
  const updated: Record<string, unknown>[] = [];
  f.call.mockImplementation(async (method, args) => {
    if (method === "conversations.info") return { channel: { name: "alerts", is_private: true } };
    if (method === "chat.getPermalink") return { permalink: `https://example.slack.com/archives/CONE/p${args?.message_ts}` };
    return { ok: true };
  });
  f.harness.sdk.stub("plugins.callRpc", async ({ method, input }: { method: string; input: any }) => {
    if (method === "listTaskRows") {
      return {
        tasks: [
          { id: "c1", key: "EXA-1", projectId: project.id, status: "incoming" },
          { id: "c2", key: "EXA-2", projectId: project.id, status: "incoming", source: { label: "Slack · #alerts", url: "https://example.slack.com/existing" } },
          { id: "c3", key: "EXA-3", projectId: project.id, status: "incoming" },
        ],
      };
    }
    if (method === "updateTask") {
      updated.push(input);
      if (input.taskId === "c3") {
        return { ok: false, error: { code: "task_source_refused", message: "Only the plugin that created this card can set its source" } };
      }
      return { ok: true, task: { id: input.taskId, key: "EXA-1", projectId: project.id, status: "incoming", source: input.source } };
    }
    throw new Error(method);
  });

  await f.intake.syncSources(f.error);
  expect(updated).toEqual([
    { taskId: "c1", source: { label: "Slack · #alerts", url: "https://example.slack.com/archives/CONE/p10.1" } },
    { taskId: "c3", source: { label: "Slack · #alerts", url: "https://example.slack.com/archives/CONE/p10.3" } },
  ]);
  for (const call of updated) expect(call).not.toHaveProperty("description");
  expect(f.store.all<Card>("SELECT * FROM cards ORDER BY id").map((c) => [c.id, c.sourced])).toEqual([
    ["c1", 1],
    ["c2", 1],
    ["c3", 1],
    ["c4", 1],
  ]);
  expect(f.harness.logEntries.some((entry) => entry.level === "warn" && entry.message.includes("EXA-3"))).toBe(true);
  expect(f.error).not.toHaveBeenCalled();

  await f.intake.syncSources(f.error);
  expect(updated).toHaveLength(2);
});

it("adds one random state emoji once per message and preserves it across delivery retries", async () => {
  const f = fixture();
  f.store.ingest(f.link, message("Add random emoji"), identity);
  await f.selectTask();
  f.call.mockClear();
  f.call.mockImplementation(async (method) => {
    if (method === "chat.getPermalink") return { permalink: "https://example.com/p1" };
    if (method === "conversations.info") return { channel: { name: "requests", is_private: false } };
    if (method === "chat.postMessage") throw new SlackError("ratelimited");
    return { ok: true };
  });
  await f.drain();
  const createdAttempt = String(f.call.mock.calls.find(([m]) => m === "chat.postMessage")?.[1]?.text);
  const createdEmoji = createdAttempt.split(" ").at(-1)!;
  expect(statusEmojis.waiting).toContain(createdEmoji);
  expect(createdAttempt).toBe(`Задача EXA-1 создана. Она ждёт разбора ${createdEmoji}`);

  f.call.mockClear().mockImplementation(async (method) => {
    if (method === "chat.postMessage") return { ok: true, ts: "12.000001" };
    return { ok: true };
  });
  await f.drain();
  const createdSent = String(f.call.mock.calls.find(([m]) => m === "chat.postMessage")?.[1]?.text);
  expect(createdSent).toBe(createdAttempt);

  f.task.status = "in_progress";
  await f.intake.complete();
  f.call.mockClear().mockRejectedValueOnce(new SlackError("ratelimited")).mockResolvedValueOnce({ ok: true, ts: "13.000001" });
  await f.drain();
  const workingAttempt = String(f.call.mock.calls[0]?.[1]?.text);
  const workingEmoji = workingAttempt.split(" ").at(-1)!;
  expect(statusEmojis.working).toContain(workingEmoji);
  expect(workingAttempt).toBe(`Задача EXA-1 взята в работу ${workingEmoji}`);
  await f.drain();
  expect(String(f.call.mock.calls[1]?.[1]?.text)).toBe(workingAttempt);

  f.task.status = "delivered";
  await f.intake.complete();
  f.call.mockClear().mockRejectedValueOnce(new SlackError("ratelimited")).mockResolvedValueOnce({ ok: true, ts: "14.000001" });
  await f.drain();
  const doneAttempt = String(f.call.mock.calls[0]?.[1]?.text);
  const doneEmoji = doneAttempt.split(" ").at(-1)!;
  expect(statusEmojis.done).toContain(doneEmoji);
  expect(doneAttempt).toBe(`Задача EXA-1 выполнена ${doneEmoji}`);
  await f.drain();
  expect(String(f.call.mock.calls[1]?.[1]?.text)).toBe(doneAttempt);

  f.task.status = "canceled";
  await f.intake.complete();
  f.call.mockClear().mockRejectedValueOnce(new SlackError("ratelimited")).mockResolvedValueOnce({ ok: true, ts: "15.000001" });
  await f.drain();
  const canceledAttempt = String(f.call.mock.calls[0]?.[1]?.text);
  const canceledEmoji = canceledAttempt.split(" ").at(-1)!;
  expect(statusEmojis.canceled).toContain(canceledEmoji);
  expect(canceledAttempt).toBe(`Задача EXA-1 отменена ${canceledEmoji}`);
  await f.drain();
  expect(String(f.call.mock.calls[1]?.[1]?.text)).toBe(canceledAttempt);
});

it("stores a fill instead of notifying the manager when card filling is enabled", async () => {
  const f = fixture();
  f.sessions.set(project.id, "cardRole", "filler");
  f.store.ingest(f.link, message("Create a card"), identity);
  await f.selectTask();
  f.send.mockClear();
  await f.drain();
  expect(f.store.one("SELECT * FROM fills WHERE task=?", f.task.id)).toMatchObject({ task: f.task.id, attempted: null });
  expect(f.store.one("SELECT * FROM task_notices WHERE task=?", f.task.id)).toBeUndefined();
  expect(f.send).not.toHaveBeenCalled();
});
