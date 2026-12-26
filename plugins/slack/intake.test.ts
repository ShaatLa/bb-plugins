import { expect, it } from "vitest";
import { fixture, identity, message } from "./fixture";
import { intent } from "./routing";
import { receive } from "./socket";
import { interact } from "./actions";
import { recover } from "./slack";
import type { Row } from "./store";

it.each([
  ["Подскажите, где скачать отчёт?", "question"],
  ["А в Excel можно?", "question"],
  ["Тогда заведите, пожалуйста, задачу на выгрузку отчётов в XLSX.", "task"],
  ["Исправьте, пожалуйста, экспорт отчёта.", "task"],
  ["Илья, ты уже отправил отчёт?", "ignore"],
  ["Было бы здорово получать эти отчёты в Excel…", "clarify"],
  ["Нашла, спасибо!", "ignore"],
  ["<@UOTHER> did you get it?", "ignore"],
  ["Thanks!", "ignore"],
  ["Could you fix this?", "task"],
  ["Can I export?", "question"],
  ["Please open an issue for this", "task"],
  ["Don't create a task", "ignore"],
  ["Does this work?", "question"],
])("routes %s", (text, want) => expect(intent(text, true, "UBOT")).toBe(want));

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
  await expect(recover(f.api, f.store, f.link, identity.bot, 12)).rejects.toThrow();
  expect(f.store.current(f.link.id)?.covered).toBe(10);
  for (const body of responses) f.call.mockResolvedValueOnce(body);
  await recover(f.api, f.store, f.link, identity.bot, 12);
  expect(f.call.mock.calls[2][1]).not.toHaveProperty("oldest");
  expect(f.store.all("SELECT * FROM inbox")).toHaveLength(1);
  f.store.ingest(f.link, reply, identity.bot);
  await f.drain();
  expect(f.store.card(f.link.id, old.ts)).toBeDefined();
  expect(f.store.current(f.link.id)?.covered).toBe(12);
});

it("requires the author, channel, thread and pending result before creating once", async () => {
  const f = fixture();
  f.state.dod = "on";
  const m = message("Было бы хорошо добавить PDF");
  f.store.ingest(f.link, m, identity.bot);
  await f.drain();
  const row = f.store.all<Row>("SELECT * FROM inbox")[0];
  const base = { team: { id: identity.team }, user: { id: "UONE" } };
  const act = (body: object) => interact(f.api, f.store, identity.team, body, f.error);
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
  expect(f.store.row(row.id)?.state).toBe("choice");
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
  f.store.ingest(f.link, message("Fix this"), identity.bot);
  f.call.mockImplementationOnce(async () => {
    f.store.bind(identity.team, "CONE", "other");
    return { permalink: "https://example.com" };
  });
  await f.drain();
  expect(f.rpc.mock.calls.some(([x]) => x.method === "createTask")).toBe(false);
});

it("resolves the default completion role and respects disabled and missing roles", async () => {
  const f = fixture();
  f.store.ingest(f.link, message("Fix the export"), identity.bot);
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
