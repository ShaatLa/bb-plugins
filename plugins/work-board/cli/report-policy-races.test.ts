import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import plugin from "../server";

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

it.each([true, false])("keeps a newer Handoff while parent lookup waits (enabled=%s)", async (enabled) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const entered = deferred(), release = deferred();
  try {
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await harness.runCli(["create", "--project", "EXA", "--title", "Card"]);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (threadId === "thr_parent") { entered.release(); await release.promise; }
      return makeThreadResponse({ id: threadId, status: "active", parentThreadId: threadId === "thr_child" ? "thr_parent" : null });
    });
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    harness.sdk.stub("threads.send", async () => ({}) as never);
    const pending = harness.runCli(["report", "EXA-1", "--kind", "ready", "--body", "Done"], { threadId: "thr_child" });
    await entered.promise;
    await harness.runCli(["update", "EXA-1", "--progress", "New work\nHandoff: /notes/new.md"], { threadId: "thr_child" });
    if (!enabled) await harness.runCli(["config", "set", "notifyReadyReports", "off", "--project", "EXA"]);
    release.release();
    expect((await pending).exitCode).toBe(0);
    expect(JSON.parse((await harness.runCli(["show", "EXA-1", "--json"])).stdout).task.progressNote).toBe("Handoff: /notes/new.md\n\n**READY**\n\nDone");
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(enabled ? 1 : 0);
  } finally { release.release(); await harness.dispose(); }
});

it("uses the moved card's current project policy after a held queue read", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const entered = deferred(), release = deferred();
  try {
    await plugin(bb);
    for (const prefix of ["ONE", "TWO"]) await harness.runCli(["project", "create", "--name", prefix, "--prefix", prefix]);
    await harness.runCli(["create", "--project", "ONE", "--title", "Card"]);
    await harness.runCli(["config", "set", "notifyReadyReports", "off", "--project", "TWO"]);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: threadId === "thr_child" ? "thr_parent" : null }));
    harness.sdk.stub("threads.queuedMessages.list", async () => { entered.release(); await release.promise; return []; });
    harness.sdk.stub("threads.send", async () => ({}) as never);
    const pending = harness.runCli(["report", "ONE-1", "--kind", "ready", "--body", "Done", "--json"], { threadId: "thr_child" });
    await entered.promise;
    expect((await harness.runCli(["move", "ONE-1", "--project", "TWO"])).exitCode).toBe(0);
    release.release();
    const result = await pending;
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ accepted: true, delivery: "suppressed_by_policy", notified: false });
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(0);
  } finally { release.release(); await harness.dispose(); }
});

it.each(["new progress", "new handoff", "unchanged"] as const)("keeps %s while a long report send is pending", async (change) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const entered = deferred(), release = deferred();
  try {
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await harness.runCli(["create", "--project", "EXA", "--title", "Card"]);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: threadId === "thr_child" ? "thr_parent" : null }));
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    harness.sdk.stub("threads.send", async () => { entered.release(); await release.promise; return {} as never; });
    const pending = harness.runCli(["report", "EXA-1", "--kind", "ready", "--body", "é".repeat(3000)], { threadId: "thr_child" });
    await entered.promise;
    const newer = change === "new progress" ? "Newer progress" : "Handoff: /notes/new.md";
    if (change !== "unchanged") expect((await harness.runCli(["update", "EXA-1", "--progress", newer], { threadId: "thr_child" })).exitCode).toBe(0);
    release.release();
    expect((await pending).exitCode).toBe(0);
    const note = JSON.parse((await harness.runCli(["show", "EXA-1", "--json"])).stdout).task.progressNote as string;
    if (change === "unchanged") expect(note).toContain("… (cut; the full report went to @thread:thr_parent)");
    else expect(note).toBe(newer);
  } finally { release.release(); await harness.dispose(); }
});

it.each(["missing", "archived"] as const)("suppresses after a deferred %s recipient read fails", async (reason) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const entered = deferred(), release = deferred();
  try {
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await harness.runCli(["create", "--project", "EXA", "--title", "Card"]);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (threadId === "thr_parent") {
        entered.release(); await release.promise;
        if (reason === "missing") throw new Error("recipient missing");
        return { ...makeThreadResponse({ id: threadId, status: "active" }), archivedAt: 1 } as never;
      }
      return makeThreadResponse({ id: threadId, status: "active", parentThreadId: "thr_parent" });
    });
    const pending = harness.runCli(["report", "EXA-1", "--kind", "ready", "--body", "Done", "--json"], { threadId: "thr_child" });
    await entered.promise;
    await harness.runCli(["config", "set", "notifyReadyReports", "off", "--project", "EXA"]);
    release.release();
    const result = await pending;
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ accepted: true, delivery: "suppressed_by_policy", notified: false, stateUpdated: true });
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(0);
  } finally { release.release(); await harness.dispose(); }
});

it.each(["append", "send"] as const)("preserves the %s outcome when policy changes before its response", async (path) => {
  for (const outcome of ["accepted", "definite", "unknown"] as const) for (const format of ["human", "json"] as const) {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    const entered = deferred(), release = deferred();
    try {
      await plugin(bb);
      await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
      await harness.runCli(["create", "--project", "EXA", "--title", "Card"]);
      harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: threadId === "thr_child" ? "thr_parent" : null }));
      const row = { id: "queued_example", originPluginId: "work-board", state: "waiting", editable: true, updatedAt: 1, content: [{ type: "text", text: "Previous", mentions: [] }] };
      harness.sdk.stub("threads.queuedMessages.list", async () => path === "append" ? [row] as never : []);
      const write = async () => {
        entered.release(); await release.promise;
        if (outcome === "definite") throw Object.assign(new Error("rejected"), { status: 400 });
        if (outcome === "unknown") throw new Error("response lost");
        return {} as never;
      };
      harness.sdk.stub("threads.queuedMessages.update", write);
      harness.sdk.stub("threads.send", write);
      const pending = harness.runCli(["report", "EXA-1", "--kind", "ready", "--body", "Done", ...(format === "json" ? ["--json"] : [])], { threadId: "thr_child" });
      await entered.promise;
      await harness.runCli(["config", "set", "notifyReadyReports", "off", "--project", "EXA"]);
      release.release();
      const result = await pending;
      expect(result.exitCode).toBe(outcome === "accepted" ? 0 : 1);
      if (format === "json") {
        const receipt = JSON.parse(result.stdout);
        if (outcome === "accepted") expect(receipt).toEqual({ parentThreadId: "thr_parent", notified: true, stateUpdated: true, attached: true, warnings: [] });
        else expect(receipt).toEqual({ parentThreadId: "thr_parent", notified: false, stateUpdated: true, delivery: outcome === "unknown" ? "unknown" : "failed_no_hint", attached: true, warnings: [] });
      } else if (outcome === "accepted") expect(result.stdout).toBe("Reported ready on EXA-1 to @thread:thr_parent; Current state replaced");
      else if (outcome === "unknown") expect(result.stderr.trim()).toBe("Delivery of the ready report to thr_parent cannot be confirmed");
      else expect(result.stderr.trim()).toBe("Saved the ready report as Current state of EXA-1, but could not wake parent thr_parent");
      expect(result.stdout + result.stderr).not.toContain("Queue it yourself");
      expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(path === "append" ? 1 : 0);
      expect(harness.sdk.callsTo("threads.send")).toHaveLength(path === "send" ? 1 : 0);
    } finally { release.release(); await harness.dispose(); }
  }
});

it("suppresses disabled reports without a parent lookup, while retaining only non-helper state", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await harness.runCli(["create", "--project", "EXA", "--title", "Card"]);
    const parents: Record<string, string | null> = { thr_holder: "thr_archived", thr_helper: "thr_holder", thr_orphan: null };
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (threadId === "thr_archived") throw new Error("must not read disabled recipient");
      return makeThreadResponse({ id: threadId, status: "active", parentThreadId: parents[threadId] ?? null });
    });
    const set = (key: string, value: string) => harness.runCli(["config", "set", key, value, "--project", "EXA"]);
    for (const key of ["notifyReadyReports", "notifyQuestionReports", "notifyBlockerReports"]) await set(key, "off");
    const report = (threadId: string, kind: string, body: string, json = false) => harness.runCli(["report", "EXA-1", "--kind", kind, "--body", body, ...(kind === "ready" ? [] : ["--need", "Please decide."]), ...(json ? ["--json"] : [])], { threadId });
    const holder = JSON.parse((await report("thr_holder", "ready", "Holding", true)).stdout);
    expect(holder).toMatchObject({ accepted: true, delivery: "suppressed_by_policy", notified: false, stateUpdated: true, attached: true });
    const helper = JSON.parse((await report("thr_helper", "blocker", "Blocked", true)).stdout);
    expect(helper).toMatchObject({ accepted: true, delivery: "suppressed_by_policy", notified: false, stateUpdated: false, attached: false });
    expect(JSON.parse((await harness.runCli(["show", "EXA-1", "--json"])).stdout).task.progressNote).toBe("**READY**\n\nHolding");
    expect(JSON.parse((await harness.runCli(["comment", "list", "EXA-1", "--json"])).stdout).comments).toEqual([]);
    expect((await report("thr_orphan", "question", "Question")).stdout).toContain("QUESTION accepted; not delivered by policy");
    const card = JSON.parse((await harness.runCli(["show", "EXA-1", "--json"])).stdout).task;
    expect(card.progressNote).toContain("QUESTION");
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(0);
    expect(harness.sdk.callsTo("threads.get").some(([arg]: any) => arg.threadId === "thr_archived")).toBe(false);
  } finally { await harness.dispose(); }
});

it("keeps validation and honest truncation while a report is disabled", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await harness.runCli(["create", "--project", "EXA", "--title", "Card"]);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: null }));
    await harness.runCli(["config", "set", "notifyQuestionReports", "off", "--project", "EXA"]);
    const invalid = await harness.runCli(["report", "EXA-1", "--kind", "question", "--body", "Details"], { threadId: "thr_orphan" });
    expect(invalid.exitCode).toBe(1);
    const valid = await harness.runCli(["report", "EXA-1", "--kind", "question", "--need", "Decide.", "--body", "é".repeat(3000)], { threadId: "thr_orphan" });
    expect(valid.exitCode).toBe(0);
    const note = JSON.parse((await harness.runCli(["show", "EXA-1", "--json"])).stdout).task.progressNote as string;
    expect(note).toContain("… (cut)");
    expect(note).not.toContain("full report went");
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  } finally { await harness.dispose(); }
});

it.each(["human", "json"] as const)("reports a lost send response without a resend hint (%s)", async (format) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await harness.runCli(["create", "--project", "EXA", "--title", "Card"]);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: threadId === "thr_child" ? "thr_parent" : null }));
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    harness.sdk.stub("threads.send", async () => {
      await harness.runCli(["config", "set", "notifyReadyReports", "off", "--project", "EXA"]);
      throw new Error("lost response");
    });
    const result = await harness.runCli(["report", "EXA-1", "--kind", "ready", "--body", "Done", ...(format === "json" ? ["--json"] : [])], { threadId: "thr_child" });
    expect(result.exitCode).toBe(1);
    if (format === "json") expect(JSON.parse(result.stdout)).toMatchObject({ notified: false, delivery: "unknown" });
    else expect(result.stderr).toContain("cannot be confirmed");
    expect(result.stdout + result.stderr).not.toContain("Queue it yourself");
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
  } finally { await harness.dispose(); }
});

it("keeps the manual hint only for a definite failure while delivery remains enabled", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await harness.runCli(["create", "--project", "EXA", "--title", "Card"]);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: threadId === "thr_child" ? "thr_parent" : null }));
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    let disable = false;
    harness.sdk.stub("threads.send", async () => {
      if (disable) await harness.runCli(["config", "set", "notifyReadyReports", "off", "--project", "EXA"]);
      throw Object.assign(new Error("rejected"), { status: 400 });
    });
    const report = () => harness.runCli(["report", "EXA-1", "--kind", "ready", "--body", "Done"], { threadId: "thr_child" });
    const failure = await report();
    expect(failure.exitCode).toBe(1);
    expect(failure.stderr).toContain("Queue it yourself");
    disable = true;
    const disabledFailure = await report();
    expect(disabledFailure.exitCode).toBe(1);
    expect(disabledFailure.stderr).toContain("could not wake parent");
    expect(disabledFailure.stderr).not.toContain("Queue it yourself");
  } finally { await harness.dispose(); }
});

it.each([true, false])("checks the manual hint after a held attachment (enabled=%s)", async (stillEnabled) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const entered = deferred(), release = deferred();
  let writeFailed = false;
  try {
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await harness.runCli(["create", "--project", "EXA", "--title", "Card"]);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (threadId === "thr_child" && writeFailed) { entered.release(); await release.promise; }
      return makeThreadResponse({ id: threadId, status: "active", parentThreadId: threadId === "thr_child" ? "thr_parent" : null });
    });
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    harness.sdk.stub("threads.send", async () => { writeFailed = true; throw Object.assign(new Error("rejected"), { status: 400 }); });
    const pending = harness.runCli(["report", "EXA-1", "--kind", "ready", "--body", "Done"], { threadId: "thr_child" });
    await entered.promise;
    if (!stillEnabled) await harness.runCli(["config", "set", "notifyReadyReports", "off", "--project", "EXA"]);
    release.release();
    const result = await pending;
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("could not wake parent");
    expect(result.stderr.includes("Queue it yourself")).toBe(stillEnabled);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
  } finally { release.release(); await harness.dispose(); }
});

it("does not offer a resend after the card moves to a project with reporting off during attachment", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const entered = deferred(), release = deferred();
  let writeFailed = false;
  try {
    await plugin(bb);
    for (const prefix of ["ONE", "TWO"]) await harness.runCli(["project", "create", "--name", prefix, "--prefix", prefix]);
    await harness.runCli(["create", "--project", "ONE", "--title", "Card"]);
    await harness.runCli(["config", "set", "notifyReadyReports", "off", "--project", "TWO"]);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (threadId === "thr_child" && writeFailed) { entered.release(); await release.promise; }
      return makeThreadResponse({ id: threadId, status: "active", parentThreadId: threadId === "thr_child" ? "thr_parent" : null });
    });
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    harness.sdk.stub("threads.send", async () => { writeFailed = true; throw Object.assign(new Error("rejected"), { status: 400 }); });
    const pending = harness.runCli(["report", "ONE-1", "--kind", "ready", "--body", "Done"], { threadId: "thr_child" });
    await entered.promise;
    expect((await harness.runCli(["move", "ONE-1", "--project", "TWO"])).exitCode).toBe(0);
    release.release();
    const result = await pending;
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("could not wake parent");
    expect(result.stderr).not.toContain("Queue it yourself");
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
  } finally { release.release(); await harness.dispose(); }
});

it("suppresses a recipient preflight failure if policy switches off while the read is pending", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await harness.runCli(["create", "--project", "EXA", "--title", "Card"]);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (threadId === "thr_parent") {
        await harness.runCli(["config", "set", "notifyReadyReports", "off", "--project", "EXA"]);
        throw new Error("recipient gone");
      }
      return makeThreadResponse({ id: threadId, status: "active", parentThreadId: "thr_parent" });
    });
    const result = await harness.runCli(["report", "EXA-1", "--kind", "ready", "--body", "Done", "--json"], { threadId: "thr_child" });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ accepted: true, delivery: "suppressed_by_policy", notified: false });
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  } finally { await harness.dispose(); }
});

it.each(["human", "json"] as const)("keeps a lost append outcome uncertain without another write (%s)", async (format) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await harness.runCli(["create", "--project", "EXA", "--title", "Card"]);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: threadId === "thr_child" ? "thr_parent" : null }));
    harness.sdk.stub("threads.queuedMessages.list", async () => [{ id: "queued_example", originPluginId: "work-board", state: "waiting", editable: true, updatedAt: 1, content: [{ type: "text", text: "Previous", mentions: [] }] }] as never);
    harness.sdk.stub("threads.queuedMessages.update", async () => {
      await harness.runCli(["config", "set", "notifyReadyReports", "off", "--project", "EXA"]);
      throw new Error("lost append response");
    });
    const result = await harness.runCli(["report", "EXA-1", "--kind", "ready", "--body", "Done", ...(format === "json" ? ["--json"] : [])], { threadId: "thr_child" });
    expect(result.exitCode).toBe(1);
    if (format === "json") expect(JSON.parse(result.stdout)).toMatchObject({ notified: false, delivery: "unknown" });
    else expect(result.stderr).toContain("cannot be confirmed");
    expect(result.stdout + result.stderr).not.toContain("Queue it yourself");
    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  } finally { await harness.dispose(); }
});

it("does not require an archived parent when the report is off", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await harness.runCli(["create", "--project", "EXA", "--title", "Card"]);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => ({ ...makeThreadResponse({ id: threadId, status: "active", parentThreadId: threadId === "thr_child" ? "thr_parent" : null }), archivedAt: threadId === "thr_parent" ? 1 : null }) as never);
    await harness.runCli(["config", "set", "notifyBlockerReports", "off", "--project", "EXA"]);
    const args = ["report", "EXA-1", "--kind", "blocker", "--need", "Fix it.", "--body", "Blocked"];
    expect((await harness.runCli(args, { threadId: "thr_child" })).stdout).toContain("BLOCKER accepted; not delivered by policy");
    await harness.runCli(["config", "set", "notifyBlockerReports", "on", "--project", "EXA"]);
    expect((await harness.runCli(args, { threadId: "thr_child" })).stderr).toContain("archived or deleted");
  } finally { await harness.dispose(); }
});
