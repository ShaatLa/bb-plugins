import { expect, it, vi } from "vitest";
import { fixture, identity, message } from "./fixture";
import { receive } from "./socket";
import { interact } from "./actions";
import { recover } from "./slack";
import { title } from "./messages";
import type { Row } from "./store";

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
  expect(f.call).not.toHaveBeenCalled();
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
  expect(f.call).toHaveBeenCalledTimes(2);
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
