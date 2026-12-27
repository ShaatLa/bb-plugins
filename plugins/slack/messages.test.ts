import { expect, it, vi } from "vitest";
import { interact } from "./actions";
import { fixture, identity, message } from "./fixture";
import { messages, messagesOutput } from "./messages";

function setup() {
  const f = fixture();
  const thread: object[] = [];
  const scopes = { users: true };
  f.call.mockImplementation(async (method, args) => {
    if (method === "conversations.info") return { channel: { name: "requests", is_private: true } };
    if (method === "users.info") {
      if (!scopes.users) throw new Error("missing_scope");
      return { user: { name: "uone", profile: { display_name: "Example Author" } } };
    }
    if (method === "chat.getPermalink") return { permalink: "https://example.com/p" + args?.message_ts };
    if (method === "conversations.replies") return { messages: thread };
    return { ok: true };
  });
  const session = { api: f.api, identity };
  const get = async (id: string) => messagesOutput.parse(await messages(f.store, session, id));
  return { ...f, thread, scopes, session, get };
}

it("follows a request from waiting to the answer and reports each change", async () => {
  const f = setup();
  const { id } = await f.question("Is a &lt; b?");
  f.store.ingest(f.link, message("second", "12.000001"), identity);
  await f.drain();
  expect(await f.get(id)).toEqual({
    waiting: 1,
    messages: [
      {
        channel: { name: "requests", private: true },
        author: "Example Author",
        text: "Is a < b?",
        at: 11000,
        url: "https://example.com/p11.000001",
        outcome: "waiting",
        reply: null,
        card: null,
      },
    ],
  });
  const changes = () => f.harness.experimental_rpcInvalidations.length;
  let before = changes();
  const [, second] = JSON.parse(String(await f.tool(id))).untrustedMessages;
  expect(changes()).toBeGreaterThan(before);
  expect(await f.get(id)).toMatchObject({ waiting: 0, messages: [{ outcome: "working" }, { outcome: "working" }] });
  await f.tool(id, "Use <Export>");
  await f.decide(second.id, "skip");
  before = changes();
  await f.drain();
  expect(changes()).toBeGreaterThan(before);
  expect(f.harness.experimental_rpcInvalidations.at(-1)).toEqual(["messages"]);
  expect(await f.get(id)).toMatchObject({
    messages: [
      { outcome: "answered", reply: { text: "Use <Export>", at: expect.any(Number) } },
      { text: "second", outcome: "skipped", reply: null },
    ],
  });
});

it("names the card only once the offered task is created", async () => {
  const f = setup();
  f.store.ingest(f.link, message("Add an export"), identity);
  const job = await f.selectTask();
  expect(await f.get(job.id)).toMatchObject({ messages: [{ outcome: "offered", card: null, reply: null }] });
  await f.drain();
  expect(await f.get(job.id)).toMatchObject({ messages: [{ outcome: "created", card: "EXA-1" }] });
});

it("follows a rerouted message and leaves the author empty without the scope", async () => {
  const f = setup();
  f.scopes.users = false;
  const { id } = await f.question();
  f.state.manager = "thr_new";
  await f.dispatch();
  expect(await f.get(id)).toMatchObject({ waiting: 0, messages: [{ outcome: "waiting", author: "" }] });
  f.scopes.users = true;
  expect((await f.get(id)).messages[0].author).toBe("Example Author");
});

it("marks only the accepted offer of a thread as created", async () => {
  const f = setup();
  const { id, root } = await f.question("Add an export");
  f.store.ingest(f.link, { ...message("Add an import", "12.000001"), thread_ts: root }, identity);
  await f.drain();
  const [, second] = JSON.parse(String(await f.tool(id))).untrustedMessages;
  await f.decide(id, "offer");
  await f.decide(second.id, "offer");
  await f.drain();
  interact(
    f.api,
    f.store,
    identity,
    {
      type: "block_actions",
      team: { id: identity.team },
      user: { id: "UONE" },
      channel: { id: f.link.channel },
      message: { thread_ts: root },
      trigger_id: "example",
      actions: [{ action_id: "task", value: second.id }],
    },
    f.error,
  );
  await f.drain();
  expect(await f.get(id)).toMatchObject({
    messages: [
      { outcome: "offered", card: null },
      { outcome: "created", card: "EXA-1" },
    ],
  });
  // A card without a recorded source cannot be told between two offers.
  f.store.run("UPDATE cards SET source=NULL");
  expect((await f.get(id)).messages.map((m) => m.card)).toEqual([null, null]);
});

// As left by an earlier release: the reply and its time were not stored.
const forget = (f: ReturnType<typeof setup>) => {
  f.store.run("UPDATE inbox SET reply=NULL");
  f.store.run("UPDATE jobs SET posted=NULL");
};

it("reads an earlier lone reply from the thread, whatever it says", async () => {
  const f = setup();
  const { id, root } = await f.question("Is it ready?");
  await f.tool(id);
  await f.tool(id, "answer");
  await f.drain();
  forget(f);
  f.thread.push(
    { ts: root, user: "UONE", text: "Is it ready?" },
    { ts: "12.0", user: identity.bot, text: "offer", blocks: [{ type: "actions" }] },
    { ts: "14.0", user: identity.bot, text: "Задача EXA-1 выполнена. &amp; installed" },
  );
  expect((await f.get(id)).messages[0].reply).toEqual({ text: "Задача EXA-1 выполнена. & installed", at: 14000 });
});

it("leaves earlier replies empty when the thread cannot tell them apart", async () => {
  const f = setup();
  const { id, root } = await f.question("first");
  f.store.ingest(f.link, { ...message("second", "12.000001"), thread_ts: root }, identity);
  await f.drain();
  const [, second] = JSON.parse(String(await f.tool(id))).untrustedMessages;
  await f.tool(second.id, "for the second");
  await f.tool(id, "for the first");
  await f.drain();
  forget(f);
  f.thread.push(
    { ts: "13.0", user: identity.bot, text: "for the second" },
    { ts: "14.0", user: identity.bot, text: "for the first" },
  );
  expect((await f.get(id)).messages.map((m) => m.reply)).toEqual([null, null]);
});

it("matches earlier replies of one thread by their delivery time", async () => {
  const f = setup();
  const { id, root } = await f.question("first");
  f.store.ingest(f.link, { ...message("second", "12.000001"), thread_ts: root }, identity);
  await f.drain();
  const [, second] = JSON.parse(String(await f.tool(id))).untrustedMessages;
  await f.tool(id, "for the first");
  await f.tool(second.id, "for the second");
  await f.drain();
  f.store.run("UPDATE inbox SET reply=NULL");
  f.store.run("UPDATE jobs SET posted=20500 WHERE id=?", id);
  f.store.run("UPDATE jobs SET posted=90500 WHERE id=?", second.id);
  f.thread.push(
    { ts: "20.0", user: identity.bot, text: "for the first" },
    { ts: "90.0", user: identity.bot, text: "for the second" },
  );
  expect((await f.get(id)).messages.map((m) => m.reply)).toEqual([
    { text: "for the first", at: 20000 },
    { text: "for the second", at: 90000 },
  ]);
  // A second post at the same time leaves no unique match; a new connection reads the thread again.
  f.thread.push({ ts: "21.0", user: identity.bot, text: "a notice" });
  const api = Object.create(f.api) as typeof f.api;
  const again = await messages(f.store, { api, identity }, id);
  expect(again.messages.map((m) => m.reply?.text ?? null)).toEqual([null, "for the second"]);
});

it("shows a link as its label and leaves the address to the agent", async () => {
  const f = setup();
  const text =
    "*Down* &amp; slow: <https://example.com/graph?from=1&amp;to=2|See alert>\n<https://example.com/runbook> <@UTWO> &lt;https://example.com/typed|as typed&gt;";
  const { id } = await f.question(text);
  expect(JSON.parse(String(await f.tool(id))).untrustedMessages[0].text).toBe(text);
  await f.tool(id, "answer");
  await f.drain();
  f.store.run("UPDATE inbox SET reply=?", "See <https://example.com/doc|the guide> or <https://example.com/faq>");
  expect((await f.get(id)).messages[0]).toMatchObject({
    text: "*Down* & slow: See alert\nhttps://example.com/runbook <@UTWO> <https://example.com/typed|as typed>",
    reply: { text: "See the guide or https://example.com/faq" },
  });
  forget(f);
  f.thread.push({
    ts: "14.0",
    user: identity.bot,
    text: "Done: <https://example.com/report|the report>, <mailto:team@example.com|mail us>, <https://example.com/log>",
  });
  expect((await f.get(id)).messages[0].reply?.text).toBe("Done: the report, mail us, https://example.com/log");
});

it("returns nothing for an unknown id and keeps the stored part without Slack", async () => {
  const f = setup();
  expect(await f.get("unknown")).toEqual({ messages: [], waiting: 0 });
  const { id } = await f.question();
  const call = vi.mocked(f.call);
  call.mockClear();
  expect(await messages(f.store, null, id)).toMatchObject({
    messages: [{ channel: { name: "", private: null }, author: "", url: "", text: "Где скачать отчёт?" }],
  });
  expect(call).not.toHaveBeenCalled();
  f.store.bind(identity.team, "CONE", null);
  expect(await f.get(id)).toEqual({ messages: [], waiting: 0 });
});
