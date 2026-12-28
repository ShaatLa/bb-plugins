import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { onTestFinished, vi } from "vitest";
import { Board } from "./board";
import { Intake } from "./intake";
import { interact } from "./actions";
import { registerManager } from "./manager";
import { Slack } from "./slack";
import { Store, type Job } from "./store";

export const identity = { team: "TEXAMPLE", workspace: "Example", bot: "UBOT", botId: "BSLACK" };
export const project = {
  id: "tracker",
  name: "Example",
  prefix: "EXA",
  linkedBbProjectId: "proj_example",
  workflowPolicy: { doneStatus: "delivered" },
};
export const message = (text: string, ts = "11.000001") => ({
  type: "message",
  text,
  user: "UONE",
  ts,
  channel: "CONE",
});
export function fixture() {
  const { bb, harness } = createFakePluginHost({ pluginId: "slack" });
  onTestFinished(() => harness.lifecycle.dispose());
  const store = new Store(bb);
  store.bind(identity.team, "CONE", project.id, 10);
  const link = store.links(identity.team)[0];
  const api = new Slack("", "", new AbortController().signal);
  const call = vi
    .spyOn(api, "call")
    .mockImplementation(async (m) =>
      m === "chat.getPermalink"
        ? { permalink: "https://example.com/p1" }
        : m === "conversations.info"
          ? { channel: { name: "requests", is_private: false } }
          : { ok: true },
    );
  const board = new Board(bb);
  const task = { projectId: project.id, id: "card", key: "EXA-1", status: "incoming", title: "Export" };
  const state = { manager: "thr_manager", dod: "off", task, failCreate: false };
  const thread = (id = state.manager) => makeThreadResponse({ id, projectId: project.linkedBbProjectId });
  const rpc = vi.fn(async ({ method, input }: { method: string; input: any }) => {
    if (method === "listProjects") return { projects: [project] };
    if (method === "config.get")
      return { projectId: project.id, values: { manager: state.manager, dodEnabled: state.dod } };
    if (method === "getTask") return { task };
    if (method === "listTaskRows") return { tasks: input.taskIds.includes(task.id) ? [task] : [] };
    if (method === "createTask") {
      if (state.failCreate) throw new Error("timeout");
      return { ok: true, task };
    }
    throw new Error(method);
  });
  harness.sdk.stub("plugins.callRpc", rpc);
  harness.sdk.stub("threads.get", async ({ threadId }) => thread(threadId));
  const send = vi.fn(async () => ({ ok: true as const, delivery: "sent" as const, messageSequence: 1 }));
  harness.sdk.stub("threads.send", send);
  harness.sdk.stub("threads.events.list", async () => []);
  const { dispatch, sessions } = registerManager(bb, store, board, () => {}, () => api);
  const intake = new Intake(store, board, api, identity);
  const error = vi.fn();
  const drain = () => intake.drain(error);
  const question = async (text = "Где скачать отчёт?") => {
    store.ingest(link, message(text), identity);
    await drain();
    await dispatch();
    return store.all<Job>("SELECT * FROM jobs")[0];
  };
  const tool = (id: string, text?: string, threadId = state.manager) =>
    harness.callAgentTool("slack_answer", text ? { action: "answer", id, text } : { action: "fetch", id }, {
      threadId,
      projectId: project.linkedBbProjectId,
    });
  const decide = (id: string, action: "offer" | "skip") =>
    harness.callAgentTool(
      "slack_answer",
      { action, id },
      { threadId: state.manager, projectId: project.linkedBbProjectId },
    );
  const selectTask = async () => {
    await drain();
    await dispatch();
    const job = store.one<Job>("SELECT * FROM jobs WHERE state='sent'")!;
    await tool(job.id);
    await decide(job.id, "offer");
    await drain();
    interact(
      api,
      store,
      identity,
      {
        type: "block_actions",
        team: { id: identity.team },
        user: { id: "UONE" },
        channel: { id: link.channel },
        message: { thread_ts: job.root },
        trigger_id: "example",
        actions: [{ action_id: "task", value: job.id }],
      },
      error,
    );
    return job;
  };
  return {
    store,
    link,
    bb,
    board,
    harness,
    call,
    thread,
    api,
    rpc,
    task,
    send,
    state,
    dispatch,
    sessions,
    intake,
    error,
    drain,
    question,
    tool,
    decide,
    selectTask,
  };
}
