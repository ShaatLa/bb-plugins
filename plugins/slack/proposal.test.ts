import { expect, it, vi } from "vitest";
import { fixture, identity, message, project } from "./fixture";
import { interact } from "./actions";
import type { Row } from "./store";

async function offered(explicit = false) {
  const f = fixture();
  f.state.dod = "on";
  f.store.ingest(f.link, message("The report needs totals"), identity);
  f.store.ingest(f.link, { ...message("Please create a task", "12.000001"), thread_ts: "11.000001" }, identity);
  await f.drain();
  await f.dispatch();
  const rows = f.store.all<Row>("SELECT * FROM inbox ORDER BY ts");
  const first = f.store.job(rows[0].id)!;
  await f.tool(first.id);
  const id = rows[1].id;
  const offer = (extra: object) => f.harness.callAgentTool("slack_answer", { action: "offer", id, ...extra }, { threadId: f.state.manager, projectId: project.linkedBbProjectId });
  await offer({ title: "Report totals", criteria: ["Totals appear", "Totals are correct"], explicit });
  await f.drain();
  const click = (action: string, extra: object = {}) => interact(f.api, f.store, identity, {
    type: "block_actions", team: { id: identity.team }, user: { id: "UONE" }, channel: { id: f.link.channel },
    message: { thread_ts: rows[0].root }, trigger_id: "example", actions: [{ action_id: action, value: id }], ...extra,
  }, f.error);
  return { ...f, id, click, offer, root: rows[0].root };
}

it("creates the proposed subject with selected criteria and notifies the manager once", async () => {
  const f = await offered(true);
  const post = f.call.mock.calls.find(([method, body]) => method === "chat.postMessage" && JSON.stringify(body).includes("Report totals"));
  expect(JSON.stringify(post)).not.toContain("Просто обсуждаем");
  expect(JSON.stringify(post)).toContain("initial_options");
  f.click("ignore");
  expect(f.store.row(f.id)?.state).toBe("offer");
  f.click("task", { user: { id: "UOTHER" } });
  expect(f.store.row(f.id)?.state).toBe("offer");
  f.click("task", { state: { values: { ["criteria-" + f.id]: { criteria: { selected_options: [{ value: "1" }] } } } } });
  await f.drain();
  await f.drain();
  const create = f.rpc.mock.calls.find(([call]) => call.method === "createTask")![0];
  expect(create.input).toMatchObject({ title: "Report totals", dodItems: ["Totals are correct"] });
  expect(create.input.description).toContain("The report needs totals");
  const notices = f.send.mock.calls.filter(([arg]: any) => JSON.stringify(arg.input).includes("EXA-1"));
  expect(notices).toHaveLength(1);
  expect(f.store.all("SELECT * FROM task_notices")).toHaveLength(0);
});

it("keeps a suggestion usable after cancelling the custom-result modal", async () => {
  const f = await offered();
  expect(JSON.stringify(f.call.mock.calls)).toContain("Просто обсуждаем");
  f.click("result");
  expect(f.call).toHaveBeenCalledWith("views.open", expect.anything());
  expect(f.store.row(f.id)?.state).toBe("offer");
  f.click("task");
  await f.drain();
  expect(f.rpc).toHaveBeenCalledWith(expect.objectContaining({ method: "createTask", input: expect.objectContaining({ dodItems: ["Totals appear", "Totals are correct"] }) }));
});

it("accepts a custom result and directs an empty selection to the result dialog", async () => {
  const f = await offered();
  f.click("task", { state: { values: { ["criteria-" + f.id]: { criteria: { selected_options: [] } } } } });
  expect(f.store.row(f.id)?.state).toBe("result");
  f.click("result");
  interact(f.api, f.store, identity, { type: "view_submission", team: { id: identity.team }, user: { id: "UONE" },
    view: { callback_id: "slack_result", private_metadata: f.id, state: { values: { result: { text: { value: "Custom result" } } } } } }, f.error);
  await f.drain();
  expect(f.rpc).toHaveBeenCalledWith(expect.objectContaining({ method: "createTask", input: expect.objectContaining({ dodItems: ["Custom result"] }) }));
});

it("retries a failed manager notification and clears it only on success", async () => {
  const f = await offered();
  f.send.mockRejectedValueOnce(new Error("unavailable"));
  f.click("task");
  await f.drain();
  expect(f.store.all("SELECT * FROM task_notices")).toHaveLength(1);
  await f.drain();
  await f.drain();
  expect(f.store.all("SELECT * FROM task_notices")).toHaveLength(0);
  expect(f.send.mock.calls.filter(([arg]: any) => JSON.stringify(arg.input).includes("EXA-1"))).toHaveLength(2);
});

it("blocks credentials in proposal fields", async () => {
  const f = fixture();
  const job = await f.question();
  await f.tool(job.id);
  const result = await f.harness.callAgentTool("slack_answer", { action: "offer", id: job.id, title: "Report", criteria: ["password=example123"], explicit: true }, { threadId: f.state.manager, projectId: project.linkedBbProjectId });
  expect(String(result)).toContain("credential");
});


it("attaches files from every message represented in the task description", async () => {
  const f = fixture();
  const file = (id: string) => ({ id, name: id + ".txt", mimetype: "text/plain", size: 2, url_private_download: "https://files.slack.com/" + id });
  f.store.ingest(f.link, { ...message("Report discussion"), files: [file("FIRST")] }, identity);
  f.store.ingest(f.link, { ...message("Please create a task", "12.000001"), thread_ts: "11.000001", files: [file("SECOND")] }, identity);
  vi.spyOn(f.api, "download").mockImplementation(async () => new Response("ok"));
  vi.spyOn(f.board, "attachments").mockResolvedValue([]);
  const upload = vi.spyOn(f.board, "upload").mockResolvedValue(undefined);
  await f.drain();
  await f.dispatch();
  const rows = f.store.all<Row>("SELECT * FROM inbox ORDER BY ts");
  await f.tool(rows[0].id);
  await f.harness.callAgentTool("slack_answer", { action: "offer", id: rows[1].id, title: "Improve report", criteria: ["Report is complete"], explicit: true }, { threadId: f.state.manager, projectId: project.linkedBbProjectId });
  await f.drain();
  interact(f.api, f.store, identity, { type: "block_actions", team: { id: identity.team }, user: { id: "UONE" }, channel: { id: f.link.channel }, message: { thread_ts: rows[0].root }, trigger_id: "example", actions: [{ action_id: "task", value: rows[1].id }] }, f.error);
  await f.drain();
  expect(upload).toHaveBeenCalledTimes(2);
  expect(upload.mock.calls.map((args) => args[1])).toEqual([expect.stringContaining("FIRST.txt"), expect.stringContaining("SECOND.txt")]);
});

it("creates with the author's custom result directly from the offer", async () => {
  const f = await offered();
  f.click("result");
  interact(f.api, f.store, identity, { type: "view_submission", team: { id: identity.team }, user: { id: "UONE" },
    view: { callback_id: "slack_result", private_metadata: f.id, state: { values: { result: { text: { value: "My result" } } } } } }, f.error);
  await f.drain();
  expect(f.rpc).toHaveBeenCalledWith(expect.objectContaining({ method: "createTask", input: expect.objectContaining({ dodItems: ["My result"] }) }));
});

it("stores checkbox changes before the create action", async () => {
  const f = await offered();
  f.click("criteria", { actions: [{ action_id: "criteria", block_id: "criteria-" + f.id, selected_options: [{ value: "0" }] }] });
  f.click("task");
  await f.drain();
  expect(f.rpc).toHaveBeenCalledWith(expect.objectContaining({ method: "createTask", input: expect.objectContaining({ dodItems: ["Totals appear"] }) }));
});

it("retains selected criteria in the description when the project disables its Definition of done", async () => {
  const f = await offered();
  f.state.dod = "off";
  f.click("task", { state: { values: { ["criteria-" + f.id]: { criteria: { selected_options: [{ value: "1" }] } } } } });
  await f.drain();
  const create = f.rpc.mock.calls.find(([call]) => call.method === "createTask")![0];
  expect(create.input.description).toContain("Готово, когда:\n- Totals are correct");
  expect(create.input.dodItems).toBeUndefined();
});

it("retains a custom result in the description when the project disables its Definition of done", async () => {
  const f = await offered();
  f.state.dod = "off";
  f.click("result");
  interact(f.api, f.store, identity, { type: "view_submission", team: { id: identity.team }, user: { id: "UONE" },
    view: { callback_id: "slack_result", private_metadata: f.id, state: { values: { result: { text: { value: "My result" } } } } } }, f.error);
  await f.drain();
  const create = f.rpc.mock.calls.find(([call]) => call.method === "createTask")![0];
  expect(create.input.description).toContain("Готово, когда:\n- My result");
});

it("renders the approved discussion layout with a bold title and primary button", async () => {
  const f = await offered(true);
  const [, body] = f.call.mock.calls.find(([method, post]) => method === "chat.postMessage" && JSON.stringify(post).includes("Report totals"))!;
  const blocks = body!.blocks as any[];
  expect(blocks[0]).toMatchObject({ type: "rich_text", elements: [{ elements: [{ text: "Report totals", style: { bold: true } }] }] });
  expect(blocks.at(-1).elements[0]).toMatchObject({ action_id: "task", style: "primary" });
  expect(JSON.stringify(blocks)).not.toContain("Оформить задачу по этому сообщению?");
});

it("accepts a newly checked criterion after an empty submission", async () => {
  const f = await offered();
  f.click("task", { state: { values: { ["criteria-" + f.id]: { criteria: { selected_options: [] } } } } });
  expect(f.store.row(f.id)?.state).toBe("result");
  f.click("criteria", { actions: [{ action_id: "criteria", block_id: "criteria-" + f.id, selected_options: [{ value: "0" }] }] });
  f.click("task");
  await f.drain();
  expect(f.rpc).toHaveBeenCalledWith(expect.objectContaining({ method: "createTask", input: expect.objectContaining({ dodItems: ["Totals appear"] }) }));
});

it("normalizes whitespace in proposed titles and criteria", async () => {
  const f = fixture();
  const job = await f.question();
  await f.tool(job.id);
  await f.harness.callAgentTool("slack_answer", { action: "offer", id: job.id, title: "Report\n totals", criteria: ["Totals\n appear"], explicit: true }, { threadId: f.state.manager, projectId: project.linkedBbProjectId });
  expect(JSON.parse(f.store.row(job.id)!.proposal!)).toMatchObject({ title: "Report totals", criteria: ["Totals appear"] });
});

it.each(["task", "ignore"])("locks a final %s choice with the exact selected criteria", async (action) => {
  const f = await offered();
  const post = f.call.mock.calls.find(([method, body]) => method === "chat.postMessage" && JSON.stringify(body).includes("Report totals"))![1]!;
  const message = { thread_ts: f.root, ts: "14.000001", text: post.text, blocks: post.blocks };
  const state = { values: { ["criteria-" + f.id]: { criteria: { selected_options: [{ value: "1" }] } } } };
  f.click(action, { message, state });
  f.click(action, { message, state });
  const updates = f.call.mock.calls.filter(([method]) => method === "chat.update");
  expect(updates).toHaveLength(1);
  const update = updates[0][1] as any;
  expect(update).toMatchObject({ channel: f.link.channel, ts: message.ts, text: message.text });
  expect(update.blocks[1]).toMatchObject({ text: { type: "plain_text", text: "Готово, когда\n☐ Totals appear\n☑ Totals are correct" } });
  expect(update.blocks[1]).not.toHaveProperty("accessory");
  expect(update.blocks[2].elements).toEqual(expect.arrayContaining([expect.objectContaining({ disabled: true, disabled_reason: { type: "plain_text", text: action === "task" ? "Выбрано: Создать задачу" : "Выбрано: Просто обсуждаем" } })]));
  expect(update.blocks[2].elements.every((button: any) => button.disabled)).toBe(true);
});

it("keeps controls active after an empty selection and an unsubmitted modal", async () => {
  const f = await offered();
  const post = f.call.mock.calls.find(([method, body]) => method === "chat.postMessage" && JSON.stringify(body).includes("Report totals"))![1]!;
  const message = { thread_ts: f.root, ts: "14.000001", text: post.text, blocks: post.blocks };
  f.click("result", { message });
  expect(f.call.mock.calls.some(([method]) => method === "chat.update")).toBe(false);
  f.click("task", { message, state: { values: { ["criteria-" + f.id]: { criteria: { selected_options: [] } } } } });
  expect(f.call.mock.calls.some(([method]) => method === "chat.update")).toBe(false);
  expect(f.store.row(f.id)?.state).toBe("result");
});

it("creates the task only once if Slack rejects the message update", async () => {
  const f = await offered();
  const post = f.call.mock.calls.find(([method, body]) => method === "chat.postMessage" && JSON.stringify(body).includes("Report totals"))![1]!;
  const message = { thread_ts: f.root, ts: "14.000001", text: post.text, blocks: post.blocks };
  const original = f.call.getMockImplementation()!;
  f.call.mockImplementation(async (method, args, options) => {
    if (method === "chat.update") throw new Error("Slack unavailable");
    return original(method, args, options);
  });
  f.click("task", { message });
  f.click("task", { message });
  await f.drain();
  expect(f.rpc.mock.calls.filter(([call]) => call.method === "createTask")).toHaveLength(1);
  expect(f.call.mock.calls.filter(([method]) => method === "chat.update")).toHaveLength(1);
});

it.each([false, true])("locks the originating message after modal submission (separate message: %s)", async (separate) => {
  const f = await offered();
  let post = f.call.mock.calls.find(([method, body]) => method === "chat.postMessage" && JSON.stringify(body).includes("Report totals"))![1]!;
  if (separate) {
    f.click("task", { state: { values: { ["criteria-" + f.id]: { criteria: { selected_options: [] } } } } });
    await f.drain();
    post = f.call.mock.calls.find(([method, body]) => method === "chat.postMessage" && String(body?.text).includes("Что должно измениться"))![1]!;
  }
  const message = { thread_ts: f.root, ts: "14.000001", text: post.text, blocks: post.blocks };
  const original = f.call.getMockImplementation()!;
  f.call.mockImplementation(async (method, args, options) => method === "conversations.replies"
    ? { messages: [{ ts: f.root, text: "Parent without blocks" }, message] } : original(method, args, options));
  f.click("result", { message });
  const opened = f.call.mock.calls.filter(([method]) => method === "views.open").at(-1)![1] as any;
  interact(f.api, f.store, identity, { type: "view_submission", team: { id: identity.team }, user: { id: "UONE" },
    view: { callback_id: "slack_result", private_metadata: opened.view.private_metadata, state: { values: { result: { text: { value: "Custom result" } } } } } }, f.error);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const update = f.call.mock.calls.find(([method]) => method === "chat.update")?.[1] as any;
  expect(update.ts).toBe(message.ts);
  const buttons = update.blocks.find((block: any) => block.type === "actions").elements;
  expect(buttons.every((button: any) => button.disabled && button.disabled_reason.text === "Выбрано: Указать результат")).toBe(true);
  await f.drain();
  expect(f.rpc.mock.calls.filter(([call]) => call.method === "createTask")).toHaveLength(1);
});

it.each(["result", "task", "ignore"])("finishes both offer and separate prompt after final %s", async (action) => {
  const f = await offered();
  const offer = f.call.mock.calls.find(([method, body]) => method === "chat.postMessage" && JSON.stringify(body).includes("Report totals"))![1]!;
  const offerMessage = { thread_ts: f.root, ts: "14.000001", text: offer.text, blocks: offer.blocks };
  f.click("task", { message: offerMessage, state: { values: { ["criteria-" + f.id]: { criteria: { selected_options: [] } } } } });
  await f.drain();
  const prompt = f.call.mock.calls.find(([method, body]) => method === "chat.postMessage" && String(body?.text).includes("Что должно измениться"))![1]!;
  const promptMessage = { thread_ts: f.root, ts: "15.000001", text: prompt.text, blocks: prompt.blocks };
  const unrelated = { ts: "16.000001", text: "Other offer", blocks: [{ type: "actions", elements: [{ type: "button", action_id: "task", value: "another-row", text: { type: "plain_text", text: "Other" } }] }] };
  const original = f.call.getMockImplementation()!;
  f.call.mockImplementation(async (method, args, options) => method === "conversations.replies"
    ? { messages: [{ ts: f.root, text: "Plain parent" }, offerMessage, promptMessage, unrelated] } : original(method, args, options));
  if (action === "result") {
    f.click("result", { message: promptMessage });
    const opened = f.call.mock.calls.filter(([method]) => method === "views.open").at(-1)![1] as any;
    interact(f.api, f.store, identity, { type: "view_submission", team: { id: identity.team }, user: { id: "UONE" },
      view: { callback_id: "slack_result", private_metadata: opened.view.private_metadata, state: { values: { result: { text: { value: "Custom result" } } } } } }, f.error);
  } else {
    f.click("criteria", { actions: [{ action_id: "criteria", block_id: "criteria-" + f.id, selected_options: [{ value: "0" }] }] });
    f.click(action, { message: offerMessage });
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  const updates = f.call.mock.calls.filter(([method]) => method === "chat.update").map(([, body]) => body as any);
  expect(updates.map((update) => update.ts).sort()).toEqual([offerMessage.ts, promptMessage.ts]);
  const expected = action === "result" ? "Указать результат" : action === "task" ? "Создать задачу" : "Просто обсуждаем";
  expect(updates.every((update) => update.blocks.find((block: any) => block.type === "actions").elements.every((button: any) => button.disabled && button.disabled_reason.text === "Выбрано: " + expected))).toBe(true);
  const criteria = updates.find((update) => update.ts === offerMessage.ts).blocks[1].text.text;
  expect(criteria).toBe(action === "result" ? "Готово, когда\n☐ Totals appear\n☐ Totals are correct" : "Готово, когда\n☑ Totals appear\n☐ Totals are correct");
});
