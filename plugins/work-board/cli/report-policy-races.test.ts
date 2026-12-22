import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import plugin from "../server";

function deferred() { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; }

it.each(["route", "role", "mode", "other-mode"])("suppresses a stale %s after awaiting the queue", async change => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const entered = deferred(), release = deferred();
  try {
    await plugin(bb);
    const run = (args: string[]) => harness.runCli(args, { threadId: "thr_sender" });
    await run(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await run(["create", "--project", "EXA", "--title", "Card"]);
    const db = bb.storage.database();
    const { id: task } = db.prepare<[], {id: string}>("SELECT id FROM tasks LIMIT 1").get()!;
    db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role) VALUES ('link',?,'thr_lead','p','lead','idle','2026-01-01','2026-01-01','lead')").run(task);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: null }));
    harness.sdk.stub("threads.queuedMessages.list", async () => { entered.release(); await release.promise; return []; });
    harness.sdk.stub("threads.send", async () => ({}) as never);
    const pending = run(["report", "EXA-1", "--kind", "ready", "--body", "Done", "--json"]);
    await entered.promise;
    if (change === "route") await run(["config", "set", "reportTypes.ready", "none", "--project", "EXA"]);
    else if (change === "mode" || change === "other-mode") await run(["config", "set", `reportDeliveryModes.${change === "mode" ? "ready" : "question"}`, "steer", "--project", "EXA"]);
    else db.prepare("UPDATE task_threads SET role=NULL WHERE id='link'").run();
    release.release();
    const result = await pending;
    expect(result.exitCode, result.stderr).toBe(0);
    const expected = change === "other-mode" ? { outcome: "sent", reason: "delivered" } : { outcome: "suppressed", reason: "routing_changed" };
    expect(JSON.parse(result.stdout).receipts).toMatchObject([expected]);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(change === "other-mode" ? 1 : 0);
    expect(JSON.parse((await run(["report-log", "EXA-1", "--json"])).stdout).entries).toMatchObject([expected]);
  } finally { release.release(); await harness.dispose(); }
});

it("does not add a delivery pointer over a later identical state", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const entered = deferred(), release = deferred();
  try {
    await plugin(bb);
    const run = (args: string[]) => harness.runCli(args, { threadId: "thr_sender" });
    await run(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await run(["create", "--project", "EXA", "--title", "Card"]);
    const db = bb.storage.database();
    const { id: task } = db.prepare<[], {id: string}>("SELECT id FROM tasks LIMIT 1").get()!;
    db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role) VALUES ('link',?,'thr_lead','p','lead','idle','2026-01-01','2026-01-01','lead')").run(task);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: null }));
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    harness.sdk.stub("threads.send", async () => { entered.release(); await release.promise; return {} as never; });
    const pending = run(["report", "EXA-1", "--kind", "ready", "--body", "x".repeat(5000), "--json"]);
    await entered.promise;
    const current = db.prepare<[string], {progress_note: string}>("SELECT progress_note FROM tasks WHERE id=?").get(task)!.progress_note;
    await run(["update", "EXA-1", "--progress", current]);
    release.release();
    expect((await pending).exitCode).toBe(0);
    const state = db.prepare<[string], {progress_note: string; progress_kind: string | null}>("SELECT progress_note,progress_kind FROM tasks WHERE id=?").get(task)!;
    expect(state.progress_note).toBe(current);
    expect(state.progress_kind).toBeNull();
  } finally { release.release(); await harness.dispose(); }
});

it.each(["unavailable", "unknown", "failed"])("records %s without claiming delivery", async failure => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await plugin(bb);
    const run = (args: string[]) => harness.runCli(args, { threadId: "thr_sender" });
    await run(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await run(["create", "--project", "EXA", "--title", "Card"]);
    const db = bb.storage.database();
    const { id: task } = db.prepare<[], {id: string}>("SELECT id FROM tasks LIMIT 1").get()!;
    db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role) VALUES ('link',?,'thr_lead','p','lead','idle','2026-01-01','2026-01-01','lead')").run(task);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (threadId === "thr_lead" && failure === "unavailable") throw new Error("gone");
      return makeThreadResponse({ id: threadId, status: "active", parentThreadId: null });
    });
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    harness.sdk.stub("threads.send", async () => { throw Object.assign(new Error("unavailable"), failure === "failed" ? { status: 400 } : {}); });
    const result = await run(["report", "EXA-1", "--kind", "ready", "--body", "Done", "--json"]);
    expect(result.exitCode).toBe(1);
    const expected = failure === "unavailable" ? "recipient_unavailable" : failure === "unknown" ? "delivery_unknown" : "send_failed";
    expect(JSON.parse(result.stdout).receipts).toMatchObject([{ reason: expected }]);
    expect(JSON.parse((await run(["report-log", "EXA-1", "--json"])).stdout).entries).toMatchObject([{ reason: expected }]);
    expect(db.prepare<[string], {progress_kind: string}>("SELECT progress_kind FROM tasks WHERE id=?").get(task)?.progress_kind).toBe("ready");
  } finally { await harness.dispose(); }
});

it.each(["lead", "none"])("suppresses a %s report when its type is removed while looking up the sender", async route => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const entered = deferred(), release = deferred();
  try {
    await plugin(bb);
    const run = (args: string[]) => harness.runCli(args, { threadId: "thr_sender" });
    await run(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await run(["create", "--project", "EXA", "--title", "Card"]);
    const db = bb.storage.database();
    const { id: task } = db.prepare<[], {id: string}>("SELECT id FROM tasks LIMIT 1").get()!;
    db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role) VALUES ('link',?,'thr_lead','p','lead','idle','2026-01-01','2026-01-01','lead')").run(task);
    await run(["config", "set", "reportWhen.info", "Send an update.", "--project", "EXA"]);
    await run(["config", "set", "reportTypes.info", route, "--project", "EXA"]);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => { entered.release(); await release.promise; return makeThreadResponse({ id: threadId, status: "active", parentThreadId: null }); });
    harness.sdk.stub("threads.send", async () => ({}) as never);
    const pending = run(["report", "EXA-1", "--kind", "info", "--body", "Update", "--json"]);
    await entered.promise;
    expect((await run(["config", "set", "reportTypes.info", "null", "--project", "EXA"])).exitCode).toBe(0);
    release.release();
    const result = await pending;
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).receipts).toMatchObject([{ outcome: "suppressed", reason: "routing_changed" }]);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
    expect(JSON.parse((await run(["report-log", "EXA-1", "--json"])).stdout).entries).toMatchObject([{ mode: "queue", outcome: "suppressed", reason: "routing_changed" }]);
  } finally { release.release(); await harness.dispose(); }
});
