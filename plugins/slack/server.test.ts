import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import plugin from "./server";
import { project } from "./fixture";
import { Slack } from "./slack";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "slack" });
  onTestFinished(() => harness.lifecycle.dispose());
  plugin(bb);
  const service = harness.runService("socket");
  onTestFinished(async () => {
    service.controller.abort();
    await service.done;
  });
  return harness;
}
it("runs without credentials and never makes a network call", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const h = setup();
  expect(await h.callRpc("status", null)).toMatchObject({ connected: false, links: [] });
  expect(fetch).not.toHaveBeenCalled();
  const result = await h.runCli(["costs", "--json"]);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout!)).toMatchObject({ questions: 0, usd: null });
  expect(await h.callRpc("messages.get", { id: "unknown" })).toEqual({ messages: [], waiting: 0 });
});
it("handles an invalid credential without disclosing it", async () => {
  const secret = "synthetic-bot-credential";
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error(secret)));
  const h = setup();
  await h.setSettings({ botToken: secret, appToken: "example" });
  await vi.waitFor(async () =>
    expect(await h.callRpc("status", null)).toMatchObject({
      connected: false,
      problem: expect.stringMatching(/Cannot connect/),
    }),
  );
  expect(JSON.stringify([h.logEntries, await h.callRpc("status", null)])).not.toContain(secret);
});
it("binds only member channels in the authenticated workspace and disposes the socket", async () => {
  const close = vi.fn();
  class Socket {
    constructor() {
      queueMicrotask(() => this.onmessage({ data: JSON.stringify({ type: "hello" }) }));
    }
    onmessage!: (value: { data: string }) => void;
    close = close;
  }
  vi.stubGlobal("WebSocket", Socket);
  vi.spyOn(Slack.prototype, "call").mockImplementation(async function (this: Slack, m, args) {
    if (m === "auth.test") {
      this.scopes = new Set(["chat:write"]);
      return { team_id: "TEXAMPLE", team: "Example", user_id: "UBOT", bot_id: "BAPP" };
    }
    if (m === "apps.connections.open") return { url: "wss://example.com" };
    if (m === "users.conversations")
      return {
        channels: args?.types === "private_channel" ? [{ id: "CONE", name: "requests", is_private: true }] : [],
      };
    throw new Error(m);
  });
  const h = setup();
  h.sdk.stub("plugins.callRpc", async ({ method }) =>
    method === "listProjects" ? { projects: [project] } : { projectId: project.id, values: { dodEnabled: "on" } },
  );
  await h.setSettings({ botToken: "test", appToken: "sample" });
  await vi.waitFor(async () =>
    expect(await h.callRpc("status", null)).toMatchObject({ connected: true, projects: [{ result: true }] }),
  );
  expect(await h.callRpc("status", null)).toMatchObject({ problem: expect.stringContaining("files:read") });
  expect(await h.callRpc("status", null)).toMatchObject({ problem: expect.stringContaining("Missing files:write") });
  const entry = { projectId: project.id, key: "CONE", value: true, team: "TEXAMPLE" };
  await expect(h.callRpc("config.set", { ...entry, team: "TOTHER" })).rejects.toThrow();
  await expect(h.callRpc("config.set", { ...entry, key: "CUNKNOWN" })).rejects.toThrow();
  await h.callRpc("config.set", entry);
  const channel = { projectId: project.id, key: "CONE" };
  expect(await h.callRpc("config.get", channel)).toEqual({ ...channel, value: true, purpose: "discussion", delay: 5 });
  await h.callRpc("config.set", { ...entry, purpose: "alerts" });
  await h.callRpc("config.set", { ...entry, delay: 0 });
  // An omitted setting keeps the stored one.
  await h.callRpc("config.set", entry);
  const stored = { ...channel, value: true, purpose: "alerts", delay: 0 };
  expect(await h.callRpc("config.get", channel)).toEqual(stored);
  expect(await h.callRpc("status", null)).toMatchObject({ links: [{ purpose: "alerts", delay: 0 }] });
  await expect(h.callRpc("config.set", { ...entry, delay: 3 })).rejects.toThrow();
  const cli = (...args: string[]) => h.runCli(["config", "set", "CONE", ...args, "--project", "EXA"]);
  expect(JSON.parse((await cli("on", "--used-for", "discussion", "--read-after", "5")).stdout!)).toMatchObject({
    purpose: "discussion",
    delay: 5,
  });
  expect(JSON.parse((await cli("on", "--used-for", "alerts")).stdout!)).toMatchObject({ purpose: "alerts", delay: 5 });
  expect((await cli("on", "--used-for", "other")).exitCode).not.toBe(0);
  expect((await cli("on", "--read-after", "")).exitCode).not.toBe(0);
  expect((await cli("off", "--used-for", "alerts")).exitCode).not.toBe(0);
  const answerer = { projectId: project.id, key: "answerer" };
  expect(await h.callRpc("config.get", answerer)).toMatchObject({ value: "manager" });
  expect(await h.callRpc("status", null)).toMatchObject({
    projects: [{ answerer: "manager", roles: [], session: "" }],
  });
  await h.callRpc("config.set", { ...answerer, value: "session" });
  await expect(h.callRpc("config.set", { ...answerer, value: "other" })).rejects.toThrow();
  await expect(h.callRpc("config.set", { ...entry, value: "on" })).rejects.toThrow();
  for (const [key, value] of [
    ["sessionRole", "slack-responder"],
    ["sessionTier", "light"],
    ["cardRole", "filler"],
    ["cardTier", "strong"],
    ["cardEffort", "high"],
  ]) {
    const set = await h.runCli(["config", "set", key, value, "--project", "EXA"]);
    expect(JSON.parse(set.stdout!)).toMatchObject({ key, value });
    const get = await h.runCli(["config", "get", key, "--project", "EXA"]);
    expect(JSON.parse(get.stdout!)).toMatchObject({ key, value });
  }
  expect((await h.runCli(["config", "set", "sessionRole", "Not a role", "--project", "EXA"])).exitCode).not.toBe(0);
  h.sdk.stub("plugins.callRpc", async ({ pluginId, method }) => {
    if (method === "listProjects") return { projects: [project] };
    if (pluginId !== "spawn-gate") return { projectId: project.id, values: { dodEnabled: "on" } };
    return method === "roles.list.v1"
      ? { outcome: "refused", reasonCode: "no_roles", message: "Spawn Gate is off.", retryable: false }
      : { modelTiers: { light: "claude-code/model-example" } };
  });
  expect(await h.callRpc("status", null)).toMatchObject({
    projects: [
      {
        answerer: "session",
        sessionRole: "slack-responder",
        sessionTier: "light",
        tiers: ["light"],
        rolesProblem: "Spawn Gate is off.",
      },
    ],
  });
  const report = await h.runCli(["costs"]);
  expect(report.stdout).toContain("Session: answered 0");
  expect(report.stdout).toContain("Alerts: received 0");
  await h.callRpc("config.set", { ...entry, value: false });
  expect(await h.callRpc("status", null)).toMatchObject({ links: [] });
  await h.setSettings({ botToken: null });
  await vi.waitFor(() => expect(close).toHaveBeenCalled());
});

it("backfills source once on connect for cards created before the update", async () => {
  class Socket {
    constructor() {
      queueMicrotask(() => this.onmessage({ data: JSON.stringify({ type: "hello" }) }));
    }
    onmessage!: (value: { data: string }) => void;
    close = vi.fn();
  }
  vi.stubGlobal("WebSocket", Socket);
  vi.spyOn(Slack.prototype, "call").mockImplementation(async (m, args) => {
    if (m === "auth.test") return { team_id: "TEXAMPLE", team: "Example", user_id: "UBOT", bot_id: "BAPP" };
    if (m === "apps.connections.open") return { url: "wss://example.com" };
    if (m === "conversations.info") return { channel: { name: "requests", is_private: true } };
    if (m === "chat.getPermalink") return { permalink: `https://example.slack.com/archives/CONE/p${args?.message_ts}` };
    return { ok: true };
  });
  const { bb, harness: h } = createFakePluginHost({ pluginId: "slack" });
  onTestFinished(() => h.lifecycle.dispose());
  plugin(bb);
  const service = h.runService("socket");
  onTestFinished(async () => {
    service.controller.abort();
    await service.done;
  });
  const db = bb.storage.database();
  db.prepare("INSERT INTO links(id,team,channel,project,since,covered) VALUES('l1','TEXAMPLE','CONE',?,1,1)").run(project.id);
  db.prepare("INSERT INTO cards(id,key,link,root,state,sourced) VALUES('c1','EXA-1','l1','10.1','',0)").run();
  const updates: unknown[] = [];
  h.sdk.stub("plugins.callRpc", async ({ method, input }: { method: string; input: any }) => {
    if (method === "listTaskRows") return { tasks: [{ id: "c1", key: "EXA-1", projectId: project.id, status: "incoming" }] };
    if (method === "updateTask") {
      updates.push(input);
      return { ok: true, task: { id: "c1", key: "EXA-1", projectId: project.id, status: "incoming", source: input.source } };
    }
    return { projects: [project] };
  });
  await h.setSettings({ botToken: "test", appToken: "sample" });
  await vi.waitFor(() => expect(updates).toHaveLength(1));
  expect(updates[0]).toEqual({
    taskId: "c1",
    source: { label: "Slack · #requests", url: "https://example.slack.com/archives/CONE/p10.1" },
  });
  expect(db.prepare("SELECT sourced FROM cards WHERE id='c1'").get()).toEqual({ sourced: 1 });
});
